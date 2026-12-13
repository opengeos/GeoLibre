"""PostGIS read/write sidecar endpoints (psycopg).

These endpoints back the second phase of database write-back (issue #1070):
loading a PostGIS table as an editable WGS84 GeoJSON layer and committing the
edits back to the source table with per-row parameterized ``INSERT`` /
``UPDATE`` / ``DELETE`` statements keyed on the table's primary key, all inside
a single transaction.

psycopg (v3) is an optional dependency (the ``postgis`` extra): when it is not
installed, ``/postgis/status`` reports ``available: false`` and the desktop app
hides the editable-layer path, leaving the read-only Martin vector-tile flow.

Security posture:

- All identifiers (schema, table, columns) are resolved against the database
  catalogs and quoted with ``psycopg.sql.Identifier``; all values are bound as
  query parameters. Nothing from the request body is interpolated into SQL.
- Connection strings are used only for the duration of one request and are
  never logged or echoed back; error details are scrubbed of anything that
  looks like a password before they leave the sidecar.
- Writes are transactional: any failure rolls the whole commit back.
"""

from __future__ import annotations

import json
import logging
from contextlib import contextmanager
from typing import Any, Iterator, Optional

from fastapi import APIRouter, HTTPException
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
    CompiledViewPredicate,
    SavedViewDefinition,
    compile_view_predicate,
    is_caller_authorized_for_view,
    keyed_row_state_hash,
    load_saved_view_store,
    resolve_effective_capabilities,
    resolve_saved_view,
    serialize_view_summary,
    validate_features_against_view,
)
from .tenant import get_current_tenant

router = APIRouter(prefix="/postgis", tags=["postgis"])
logger = logging.getLogger(__name__)

# Statement timeout applied to every sidecar-issued session so a bad query or
# an unresponsive server cannot pin a FastAPI worker thread indefinitely.
_STATEMENT_TIMEOUT_MS = 60_000
_POSTGIS_HOSTS_ENV = "GEOLIBRE_POSTGIS_HOSTS"
_DEFAULT_POSTGRES_PORT = 5432
# Tables beyond the editable cap can still be viewed, read-only, as vector
# tiles, which stream only the tiles in view.
_VECTOR_TILES_HINT = "Load it as vector tiles to view it read-only."


def _pg_conn_healthy(conn: Any) -> bool:
    return not getattr(conn, "closed", False) and not getattr(conn, "broken", False)


def _pg_conn_probe(conn: Any) -> bool:
    """Verify an idle pooled psycopg connection is still live before reuse."""
    if not _pg_conn_healthy(conn):
        return False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        rollback = getattr(conn, "rollback", None)
        if rollback is not None:
            rollback()
        return True
    except Exception:  # noqa: BLE001
        return False


def _pg_conn_reset(conn: Any) -> None:
    rollback = getattr(conn, "rollback", None)
    if rollback is not None:
        rollback()


def _safe_rollback(conn: Any) -> bool:
    """Roll back without masking the write error that triggered the rollback.

    A broken connection (lost network, query timeout) raises from rollback()
    too; swallowing that keeps the original, scrubbed error and status intact.
    """
    rollback = getattr(conn, "rollback", None)
    if rollback is None:
        return False
    try:
        rollback()
        return True
    except Exception as exc:  # noqa: BLE001 - never mask the original error
        logger.warning("PostGIS rollback failed: %s", scrub_secrets(str(exc)))
        return False


_POSTGIS_PROBE_IDLE_AFTER_SECS = 30.0


def _build_postgis_pool() -> TenantConnectionPool:
    max_per_key, max_total, idle_ttl = pool_config_from_env()
    return TenantConnectionPool(
        max_per_key=max_per_key,
        max_total=max_total,
        idle_ttl_seconds=idle_ttl,
        is_healthy=_pg_conn_healthy,
        probe_on_checkout=_pg_conn_probe,
        probe_idle_after_seconds=_POSTGIS_PROBE_IDLE_AFTER_SECS,
        reset_conn=_pg_conn_reset,
    )


_POSTGIS_POOL = _build_postgis_pool()


def close_postgis_pool() -> int:
    """Close all idle pooled PostGIS connections across all tenants."""
    return _POSTGIS_POOL.close_all()


def psycopg_import_error() -> Optional[str]:
    """Return the psycopg import error message, or None if it imports cleanly.

    Mirrors :func:`geolibre_server.vector_ops.geopandas_import_error` so callers
    can log *why* the PostGIS runtime is unavailable.
    """
    return module_import_error("psycopg")


def _import_psycopg() -> Any:
    import psycopg
    import psycopg.conninfo  # noqa: F401 - make psycopg.conninfo reachable
    import psycopg.types.json  # noqa: F401 - make psycopg.types.json.Json reachable

    return psycopg


def _validate_postgis_target(conninfo: dict[str, str]) -> Optional[tuple[str, str]]:
    """Validate all DSN destinations against the configured host allowlist.

    Args:
        conninfo: Parsed libpq connection keywords from the request DSN.

    Returns:
        Explicit host/port overrides, or ``None`` when the allowlist is ``*``.

    Raises:
        HTTPException: If the allowlist is unset, invalid, or excludes a target.

    ``service`` can resolve or change hosts after validation, and ``hostaddr``
    can route to an IP that differs from an allowlisted hostname, so neither
    indirection is accepted when a host allowlist is active.
    """
    allowed = allowlist_from_env(
        _POSTGIS_HOSTS_ENV,
        f"PostGIS access is disabled; configure {_POSTGIS_HOSTS_ENV}",
    )
    if allowed is None:
        return None
    if conninfo.get("service"):
        raise HTTPException(
            status_code=400, detail="PostgreSQL service connection strings are not supported"
        )
    if conninfo.get("hostaddr"):
        raise HTTPException(
            status_code=400, detail="PostgreSQL hostaddr connection strings are not supported"
        )
    for forbidden in (
        "passfile",
        "servicefile",
        "sslcert",
        "sslkey",
        "sslkeylogfile",
        "sslrootcert",
        "sslcrl",
        "sslcrldir",
    ):
        if conninfo.get(forbidden):
            raise HTTPException(
                status_code=400,
                detail=f"PostgreSQL {forbidden} connection parameter is not supported",
            )
    # Strip each host before rejoining overrides; libpq treats whitespace in
    # a quoted multi-host value as part of the hostname.
    hosts = [host.strip() for host in conninfo.get("host", "").split(",")]
    if not hosts or any(not host for host in hosts):
        raise HTTPException(
            status_code=400, detail="PostgreSQL connection must specify an allowed TCP host"
        )
    raw_ports = conninfo.get("port", "")
    ports = (
        [port.strip() for port in raw_ports.split(",")]
        if raw_ports
        else [str(_DEFAULT_POSTGRES_PORT)]
    )
    if len(ports) == 1:
        ports *= len(hosts)
    if len(ports) != len(hosts):
        raise HTTPException(status_code=400, detail="Invalid PostgreSQL host/port list")
    # An empty item in libpq's comma-separated port list means that host's
    # default port (e.g. `host=a,b port=,5433`), not an invalid value.
    ports = [port if port else str(_DEFAULT_POSTGRES_PORT) for port in ports]
    for host, port_text in zip(hosts, ports):
        try:
            normalized_host = normalize_host(host)
            port = int(port_text)
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail="Invalid PostgreSQL host or port") from exc
        if not 1 <= port <= 65535:
            raise HTTPException(status_code=400, detail="Invalid PostgreSQL port")
        if not host_port_allowed(allowed, normalized_host, port):
            raise HTTPException(status_code=403, detail="PostgreSQL host or port is not allowed")
    return ",".join(hosts), ",".join(ports)


class PostgisTablesRequest(BaseModel):
    """Request body for listing the editable spatial tables of a database."""

    connection: str


class PostgisReadRequest(BaseModel):
    """Request body for reading one PostGIS table as WGS84 GeoJSON."""

    connection: str
    schema_name: str = "public"
    table: str
    geometry_column: Optional[str] = None
    excluded_fields: list[str] = []
    # Optional WGS84 bounding box [min_x, min_y, max_x, max_y] for spatial filtering.
    bbox: Optional[list[float]] = None
    # Optional name of a server-stored saved view definition (issue #1675).
    view_name: Optional[str] = None


class PostgisWriteRequest(BaseModel):
    """Request body for committing edited features back to a PostGIS table."""

    connection: str
    schema_name: str = "public"
    table: str
    geometry_column: Optional[str] = None
    geojson: dict
    # Primary-key values the edit session started from (the last read). When
    # provided, deletions are scoped to these keys, so rows inserted by another
    # session between the read and this save survive. When omitted, every row
    # absent from the payload is deleted (full-table diff).
    baseline_keys: Optional[list] = None
    # The layer's declared capabilities, forwarded by the client so a save
    # cannot quietly perform an operation the layer's own configuration
    # disallows. When a server-stored saved view also declares capability
    # restrictions, the server view always takes precedence and cannot be
    # widened by client input.
    capabilities: Optional[dict[str, bool]] = None
    # Optional map of stringified primary key -> SHA-256 state hash returned by
    # /postgis/read for optimistic concurrency checks (HTTP 409 on conflict).
    expected_row_hashes: Optional[dict[str, str]] = None
    # Optional name of a server-stored saved view definition (issue #1675).
    view_name: Optional[str] = None


# Client-side libpq messages for a server that could not be reached. They are
# produced by libpq, not by the server, and the psycopg binary wheels ship
# libpq without translations, so they stay in English.
_TRANSPORT_FAILURES = (
    "connection refused",
    "timeout expired",
    "connection timed out",
    "could not translate host name",
    "name or service not known",
    "temporary failure in name resolution",
    "no route to host",
    "network is unreachable",
    "server closed the connection unexpectedly",
    "could not connect to server",
    # A local server reached over its Unix socket that is not running.
    "is the server running locally",
    # A server that answered but cannot take a session right now; retrying
    # later is the right response (SQLSTATE 57P03 and 53300).
    "the database system is starting up",
    "the database system is shutting down",
    "too many clients",
    "remaining connection slots are reserved",
)


def _is_transport_failure(message: str) -> bool:
    """Whether a libpq connect error means the server never answered."""
    lowered = message.lower()
    return any(phrase in lowered for phrase in _TRANSPORT_FAILURES)


def _open_validated_connection(
    cleaned_connection: str,
    validated: Optional[tuple[str, str]],
    psycopg: Any,
) -> Any:
    """Open a new psycopg connection for an already-validated DSN."""
    try:
        overrides: dict[str, Any] = {}
        if validated is not None:
            validated_hosts, validated_ports = validated
            overrides = {
                "host": validated_hosts,
                "hostaddr": "",
                "port": validated_ports,
            }
        return psycopg.connect(
            cleaned_connection,
            **overrides,
            connect_timeout=10,
            options=f"-c statement_timeout={_STATEMENT_TIMEOUT_MS}",
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a stable, scrubbed error
        unreachable = isinstance(exc, psycopg.OperationalError) and _is_transport_failure(str(exc))
        raise HTTPException(
            status_code=503 if unreachable else 400,
            detail=f"Could not connect to PostgreSQL: {scrub_secrets(str(exc))}",
        ) from exc


def _validate_connection_string(connection: str) -> tuple[str, Optional[tuple[str, int]], Any]:
    """Validate *connection* against the PostGIS host allowlist and return parsed parts."""
    if not connection or not connection.strip():
        raise HTTPException(status_code=400, detail="connection is required")
    cleaned = connection.strip()
    psycopg = _import_psycopg()
    try:
        conninfo = psycopg.conninfo.conninfo_to_dict(cleaned)
        validated = _validate_postgis_target(conninfo)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a stable, scrubbed error
        unreachable = isinstance(exc, psycopg.OperationalError) and _is_transport_failure(str(exc))
        raise HTTPException(
            status_code=503 if unreachable else 400,
            detail=f"Could not connect to PostgreSQL: {scrub_secrets(str(exc))}",
        ) from exc
    return cleaned, validated, psycopg


def _connect(connection: str) -> Any:
    """Open a psycopg connection with a bounded statement timeout.

    Args:
        connection: PostgreSQL connection URI or libpq key=value string.

    Returns:
        An open ``psycopg.Connection``.

    Raises:
        HTTPException: The connection string is empty or the connection fails.
    """
    cleaned, validated, psycopg = _validate_connection_string(connection)
    return _open_validated_connection(cleaned, validated, psycopg)


_DEFAULT_CONNECT = _connect


@contextmanager
def _pooled_connection(connection: str) -> Iterator[Any]:
    """Check out a tenant-isolated pooled PostGIS connection after allowlist validation."""
    if _connect is not _DEFAULT_CONNECT:
        with _connect(connection) as conn:
            yield conn
        return
    cleaned, validated, psycopg = _validate_connection_string(connection)
    pool_key = TenantConnectionPool.hash_key(
        f"{cleaned}|{validated[0] if validated else '*'}|{validated[1] if validated else '*'}"
    )
    tenant_id = get_current_tenant()
    with _POSTGIS_POOL.connection(
        tenant_id,
        pool_key,
        lambda: _open_validated_connection(cleaned, validated, psycopg),
    ) as conn:
        yield conn


def _table_info(
    conn: Any, schema: str, table: str, geometry_column: Optional[str] = None
) -> dict[str, Any]:
    """Resolve geometry column, SRID, primary key and columns from the catalogs.

    The client only names the schema and table; every identifier used in the
    generated SQL comes from the database's own catalogs, so a request cannot
    smuggle SQL through column names.

    Args:
        conn: An open psycopg connection.
        schema: Schema name as stored in ``geometry_columns``.
        table: Table name as stored in ``geometry_columns``.
        geometry_column: Requested registered geometry column, or None to use
            the alphabetically first column for backward compatibility.

    Returns:
        A dict with ``geometry_column``, ``srid``, ``primary_key`` (None when
        the table has no usable single-column key), ``pk_is_generated`` and
        ``columns`` (non-geometry column names, in table order).

    Raises:
        HTTPException: The table is not a registered spatial table.
    """
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT f_geometry_column, srid
            FROM geometry_columns
            WHERE f_table_schema = %s AND f_table_name = %s
            ORDER BY f_geometry_column
            """,
            (schema, table),
        )
        geom_rows = cur.fetchall()
        if not geom_rows:
            raise HTTPException(
                status_code=404,
                detail=f"Spatial table not found: {schema}.{table}",
            )
        geometry_by_name = {row[0]: int(row[1] or 0) for row in geom_rows}
        if geometry_column is not None and geometry_column not in geometry_by_name:
            raise HTTPException(
                status_code=400,
                detail=(f"Geometry column not found on {schema}.{table}: {geometry_column}"),
            )
        geometry_column = geom_rows[0][0] if geometry_column is None else geometry_column
        srid = geometry_by_name[geometry_column]
        # A table can register several geometry columns; the layer edits only
        # the selected one, and the others must not leak into the attribute
        # list (they would be read as WKB hex and written back as text).
        all_geometry_columns = {row[0] for row in geom_rows}

        # Single-column primary key, if any. Composite keys are unsupported for
        # write-back (reported as no key), matching the issue's MVP scope.
        cur.execute(
            """
            SELECT a.attname,
                   (a.attidentity <> '' OR a.atthasdef) AS has_default,
                   a.attidentity = 'a' AS always_identity
            FROM pg_index i
            JOIN pg_class c ON c.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
            WHERE i.indisprimary AND n.nspname = %s AND c.relname = %s
            """,
            (schema, table),
        )
        pk_rows = cur.fetchall()
        primary_key = pk_rows[0][0] if len(pk_rows) == 1 else None
        pk_is_generated = bool(pk_rows[0][1]) if len(pk_rows) == 1 else False
        pk_always_identity = bool(pk_rows[0][2]) if len(pk_rows) == 1 else False

        cur.execute(
            """
            SELECT column_name, data_type
            FROM information_schema.columns
            WHERE table_schema = %s AND table_name = %s
            ORDER BY ordinal_position
            """,
            (schema, table),
        )
        column_rows = [row for row in cur.fetchall() if row[0] not in all_geometry_columns]
        columns = [name for name, _ in column_rows]
        # data_type distinguishes native arrays ('ARRAY') from json/jsonb, so
        # the write path can bind a Python list correctly for each.
        column_types = dict(column_rows)

    return {
        "geometry_column": geometry_column,
        "srid": srid,
        "primary_key": primary_key,
        "pk_is_generated": pk_is_generated,
        "pk_always_identity": pk_always_identity,
        "columns": columns,
        "column_types": column_types,
    }


@router.get("/status")
def postgis_status() -> dict[str, Any]:
    """Return PostGIS runtime (psycopg) availability."""
    import_error = psycopg_import_error()
    if import_error is None:
        return {
            "available": True,
            "message": "PostGIS runtime (psycopg) is available.",
        }
    logger.info("psycopg runtime unavailable: %s", import_error)
    return {
        "available": False,
        "message": "PostGIS runtime (psycopg) is not installed.",
    }


def _require_psycopg() -> None:
    import_error = psycopg_import_error()
    if import_error is not None:
        logger.info("psycopg runtime unavailable: %s", import_error)
        raise HTTPException(
            status_code=503,
            detail="psycopg is not installed in the sidecar.",
        )


@router.post("/tables")
def postgis_tables(request: PostgisTablesRequest) -> dict[str, Any]:
    """List the spatial tables of a database with their write-back readiness.

    A plain ``def`` (like the vector endpoints): psycopg is synchronous, so
    FastAPI dispatches this to its thread pool.
    """
    _require_psycopg()
    try:
        with _pooled_connection(request.connection) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT f_table_schema, f_table_name, f_geometry_column,
                           srid, type
                    FROM geometry_columns
                    ORDER BY f_table_schema, f_table_name, f_geometry_column
                    """
                )
                rows = cur.fetchall()
                cur.execute(
                    """
                    SELECT n.nspname, c.relname, min(a.attname), count(*)
                    FROM pg_index i
                    JOIN pg_class c ON c.oid = i.indrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    JOIN pg_attribute a
                        ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
                    WHERE i.indisprimary
                    GROUP BY n.nspname, c.relname
                    """
                )
                pk_by_table = {
                    (schema, table): pk if count == 1 else None
                    for schema, table, pk, count in cur.fetchall()
                }
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a stable, scrubbed error
        logger.error("PostGIS table listing failed: %s", scrub_secrets(str(exc)))
        raise HTTPException(
            status_code=400,
            detail=f"Could not list tables: {scrub_secrets(str(exc))}",
        ) from exc

    tables = [
        {
            "schema": schema,
            "table": table,
            "geometry_column": geometry_column,
            "srid": int(srid or 0),
            "geometry_type": geometry_type,
            "primary_key": pk_by_table.get((schema, table)),
        }
        for schema, table, geometry_column, srid, geometry_type in rows
    ]
    return {"tables": tables}


def _resolve_view_table_info(
    conn: Any,
    schema_name: str,
    table: str,
    request_geometry_column: Optional[str],
    view: Optional[SavedViewDefinition],
) -> dict[str, Any]:
    """Resolve table catalog metadata while binding spatial views to one geometry column.

    For spatial saved views that omit ``geometry_column``, the server binds the
    predicate to the catalog's default geometry column and rejects client
    overrides targeting a different geometry column on the same table.
    """
    if view is not None and view.spatial_filter is not None and view.geometry_column is None:
        info = _table_info(conn, schema_name, table, None)
        if (
            request_geometry_column is not None
            and request_geometry_column != info["geometry_column"]
        ):
            raise HTTPException(
                status_code=403,
                detail=(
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
    return _table_info(conn, schema_name, table, effective_geometry_column)


@router.get("/views")
def postgis_views(
    schema_name: Optional[str] = None,
    table: Optional[str] = None,
) -> dict[str, Any]:
    """List server-configured saved view metadata summaries.

    Returns non-authoritative metadata describing each view the active caller
    is authorized to access, so clients can select views and display honest
    filter summaries. Definitions remain read-only and enforced server-side.
    """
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
        "require_view": store.effective_require_view,
        "require_view_for_tables": sorted(store.require_view_for_tables),
    }


@router.get("/views/{view_name}")
def postgis_view_detail(view_name: str) -> dict[str, Any]:
    """Return metadata for a single server-configured saved view."""
    store = load_saved_view_store()
    view = store.views.get(view_name.strip())
    caller = get_current_caller()
    if view is None or not is_caller_authorized_for_view(view, caller):
        raise HTTPException(status_code=404, detail=f"Saved view not found: {view_name}")
    is_exempt = bool(
        view.own_features_only and caller is not None and caller.has_any_role(view.exempt_roles)
    )
    return {"view": serialize_view_summary(view, is_exempt=is_exempt)}


@router.post("/read")
def postgis_read(request: PostgisReadRequest) -> dict[str, Any]:
    """Read a PostGIS table as a WGS84 GeoJSON FeatureCollection.

    Geometries are transformed to EPSG:4326 server-side (the app stores and
    edits every vector layer as WGS84 GeoJSON). The primary-key value is kept
    both as ``feature.id`` and as a property so edits round-trip through the
    write endpoint keyed on it. When ``view_name`` is supplied, the server
    resolves and enforces that saved view's attribute, spatial, own-features,
    field-allowlist, and capability constraints.
    """
    _require_psycopg()
    psycopg = _import_psycopg()
    sql = psycopg.sql
    limit = db_max_features()
    bbox = validate_bbox(request.bbox)
    caller = get_current_caller()
    view = resolve_saved_view(
        request.view_name,
        schema_name=request.schema_name,
        table=request.table,
        geometry_column=request.geometry_column,
        caller=caller,
    )
    if view is not None and view.capabilities and view.capabilities.get("query") is False:
        raise HTTPException(
            status_code=403,
            detail=f"Saved view '{view.name}' does not allow querying features.",
        )
    compiled_view: Optional[CompiledViewPredicate] = None

    try:
        with _pooled_connection(request.connection) as conn:
            info = _resolve_view_table_info(
                conn,
                request.schema_name,
                request.table,
                request.geometry_column,
                view,
            )
            if view is not None:
                compiled_view = compile_view_predicate(sql, view, info, caller)
            geom = sql.Identifier(info["geometry_column"])
            # A zero/unknown SRID cannot be transformed; serve the coordinates
            # as stored (the common convention for srid 0 data is lon/lat
            # already).
            geom_expr = (
                sql.SQL("ST_AsGeoJSON(ST_Transform({geom}, 4326))").format(geom=geom)
                if info["srid"] not in (0, 4326)
                else sql.SQL("ST_AsGeoJSON({geom})").format(geom=geom)
            )
            pk = info["primary_key"]
            # Always fetch all table columns so row_state_hash matches the write
            # endpoint even when excluded_fields or a view field allowlist omits
            # columns from the response.
            read_columns = list(info["columns"])
            column_list = sql.SQL(", ").join(
                [geom_expr] + [sql.Identifier(col) for col in read_columns]
            )
            params: list[Any] = []
            where_parts: list[Any] = []
            if compiled_view is not None and compiled_view.clause is not None:
                where_parts.append(compiled_view.clause)
                params.extend(compiled_view.params)
            if bbox is not None:
                envelope = (
                    sql.SQL("ST_Transform(ST_MakeEnvelope(%s, %s, %s, %s, 4326), {srid})").format(
                        srid=sql.Literal(info["srid"])
                    )
                    if info["srid"] not in (0, 4326)
                    else sql.SQL(
                        "ST_SetSRID(ST_MakeEnvelope(%s, %s, %s, %s, 4326), {srid})"
                    ).format(srid=sql.Literal(info["srid"]))
                )
                where_parts.append(
                    sql.SQL("ST_Intersects({geom}, {env})").format(geom=geom, env=envelope)
                )
                params.extend(bbox)
            where_clause = (
                sql.SQL(" WHERE ") + sql.SQL(" AND ").join(where_parts)
                if where_parts
                else sql.SQL("")
            )
            query = sql.SQL("SELECT {columns} FROM {schema}.{table}{where} LIMIT %s").format(
                columns=column_list,
                schema=sql.Identifier(request.schema_name),
                table=sql.Identifier(request.table),
                where=where_clause,
            )
            params.append(limit + 1)
            with conn.cursor() as cur:
                # Over-fetch by one row to distinguish "exactly at the cap"
                # from "the table is larger than the cap".
                cur.execute(query, tuple(params))
                rows = cur.fetchall()
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a stable, scrubbed error
        logger.error(
            "PostGIS read of %s.%s failed: %s",
            request.schema_name,
            request.table,
            scrub_secrets(str(exc)),
        )
        raise HTTPException(
            status_code=400,
            detail=f"Could not read table: {scrub_secrets(str(exc))}",
        ) from exc

    if len(rows) > limit:
        raise feature_limit_error(limit, "editable layers", _VECTOR_TILES_HINT)

    pk = info["primary_key"]
    allowed_fields = compiled_view.allowed_fields if compiled_view is not None else None
    excluded_set = set(request.excluded_fields)
    pk_visible = pk is not None and (allowed_fields is None or pk in allowed_fields)
    use_keyed_row_hash = view is not None and allowed_fields is not None
    features = []
    row_hashes: dict[str, str] = {}
    for row in rows:
        properties_raw = {
            column: json_safe(value) for column, value in zip(read_columns, row[1:], strict=True)
        }
        geometry = json.loads(row[0]) if row[0] else None
        feature: dict[str, Any] = {
            "type": "Feature",
            "geometry": geometry,
            "properties": {
                k: v
                for k, v in properties_raw.items()
                if k not in excluded_set and (allowed_fields is None or k in allowed_fields)
            },
        }
        if pk_visible and pk is not None and properties_raw.get(pk) is not None:
            feature["id"] = properties_raw[pk]
            if use_keyed_row_hash:
                assert view is not None
                row_hashes[str(properties_raw[pk])] = keyed_row_state_hash(
                    geometry, properties_raw, view_name=view.name
                )
            else:
                row_hashes[str(properties_raw[pk])] = row_state_hash(geometry, properties_raw)
        features.append(feature)

    response: dict[str, Any] = {
        "geojson": {"type": "FeatureCollection", "features": features},
        "schema": request.schema_name,
        "table": request.table,
        "geometry_column": info["geometry_column"],
        "srid": info["srid"],
        "primary_key": pk if pk_visible else None,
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


def _geometry_param(sql: Any, srid: int) -> Any:
    """Build the SQL expression that binds a GeoJSON geometry parameter.

    The bound value is GeoJSON text (WGS84). For a projected table the geometry
    is transformed back into the stored SRID so the source keeps its CRS,
    mirroring the GeoPackage write-back behavior.
    """
    if srid in (0, 4326):
        # ST_GeomFromGeoJSON yields SRID 4326; an srid-0 column needs the
        # geometry re-stamped as "unknown" or the typmod check rejects it.
        return sql.SQL("ST_SetSRID(ST_GeomFromGeoJSON(%s), {srid})").format(srid=sql.Literal(srid))
    return sql.SQL("ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), {srid})").format(
        srid=sql.Literal(srid)
    )


def _adapt_pg_value(psycopg: Any, column: str, value: Any, column_types: dict[str, str]) -> Any:
    """Adapt a JSON property value for psycopg binding based on the column's PostgreSQL type."""
    if isinstance(value, list) and column_types.get(column) == "ARRAY":
        return value
    if isinstance(value, (dict, list)):
        return psycopg.types.json.Json(value)
    return value


_validate_features_against_view = validate_features_against_view


@router.post("/write")
def postgis_write(request: PostgisWriteRequest) -> dict[str, Any]:
    """Commit edited features back to the source PostGIS table.

    Diffs the incoming FeatureCollection against the table by primary key and
    issues parameterized statements in one transaction:

    - features whose primary-key property matches an existing row -> ``UPDATE``
      (geometry plus every property that maps to a real column), skipped when
      the payload matches the stored row so untouched features are not
      rewritten (no spurious triggers/replication/MVCC churn);
    - features without a primary-key value -> ``INSERT`` (the key comes from the
      column's identity/default);
    - rows whose key is absent from the payload -> ``DELETE``, scoped to the
      session's ``baseline_keys`` when provided so concurrently inserted rows
      survive.

    When ``view_name`` is supplied (or required by server configuration), every
    read, diff, update, insert, and delete is constrained by the server-stored
    saved view predicate. Writes that target rows outside the view or would
    place a row outside the view are refused with HTTP 403 and rolled back.

    Any failure rolls the entire commit back. Properties that do not match a
    table column are skipped and reported in ``messages`` (adding columns is a
    schema change the editor does not perform).
    """
    _require_psycopg()
    psycopg = _import_psycopg()
    sql = psycopg.sql
    caller = get_current_caller()
    view = resolve_saved_view(
        request.view_name,
        schema_name=request.schema_name,
        table=request.table,
        geometry_column=request.geometry_column,
        caller=caller,
    )

    submitted = request.geojson.get("features") if request.geojson else None
    # A delete-only change set from the offline edit outbox (it sends just the
    # changed features, with a row hash for every row it deletes) is a valid
    # save: the diff deletes exactly those rows. Any other empty payload stays
    # an error, so the direct save still refuses to empty a table.
    features = (
        []
        if request.baseline_keys
        and request.expected_row_hashes
        and all(str(key) in request.expected_row_hashes for key in request.baseline_keys)
        and isinstance(submitted, list)
        and not submitted
        else require_features(request.geojson)
    )

    with _pooled_connection(request.connection) as conn:
        info = _resolve_view_table_info(
            conn,
            request.schema_name,
            request.table,
            request.geometry_column,
            view,
        )
        pk = info["primary_key"]
        if pk is None:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"{request.schema_name}.{request.table} has no single-column "
                    "primary key; write-back requires one."
                ),
            )

        compiled_view: Optional[CompiledViewPredicate] = None
        if view is not None:
            compiled_view = compile_view_predicate(sql, view, info, caller)
            if compiled_view.allowed_fields is not None and pk not in compiled_view.allowed_fields:
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"Saved view '{view.name}' excludes the primary key '{pk}' "
                        "and is read-only."
                    ),
                )
            _validate_features_against_view(
                features,
                view=view,
                compiled_view=compiled_view,
                table_columns=set(info["columns"]),
                primary_key=pk,
                caller=caller,
            )

        writable = [
            column
            for column in info["columns"]
            if column != pk
            and (
                compiled_view is None
                or compiled_view.allowed_fields is None
                or column in compiled_view.allowed_fields
            )
        ]
        effective_capabilities = resolve_effective_capabilities(
            view.capabilities if view is not None else None,
            request.capabilities,
        )
        schema_ident = sql.Identifier(request.schema_name)
        table_ident = sql.Identifier(request.table)
        geom_ident = sql.Identifier(info["geometry_column"])
        geom_param = _geometry_param(sql, info["srid"])

        view_where_sql = (
            sql.SQL(" WHERE ") + compiled_view.clause
            if compiled_view is not None and compiled_view.clause is not None
            else sql.SQL("")
        )
        view_where_params = compiled_view.params if compiled_view is not None else ()

        skipped: set[str] = set()
        inserted = updated = 0
        try:
            with conn.cursor() as cur:
                # The diff needs the table's (or view's) full key set in memory;
                # refuse tables beyond the editable-layer cap (such a table could
                # not have been loaded through /read either), bounding both this
                # query and the set below.
                count_query = sql.SQL("SELECT count(*) FROM {schema}.{table}{where}").format(
                    schema=schema_ident, table=table_ident, where=view_where_sql
                )
                if view_where_params:
                    cur.execute(count_query, view_where_params)
                else:
                    cur.execute(count_query)
                limit = db_max_features()
                if cur.fetchone()[0] > limit:
                    raise feature_limit_error(limit, "editable write-back")
                # Read the current rows (geometry serialized exactly as /read
                # serves it) so unchanged features can be skipped instead of
                # rewritten: the client always sends the whole layer, and
                # blind updates would fire triggers, churn replication, and
                # bloat MVCC for rows the user never touched. Values are
                # normalized the same way /read serializes them, so
                # comparisons against the client's JSON-native payload match.
                geom_expr = (
                    sql.SQL("ST_AsGeoJSON(ST_Transform({geom}, 4326))").format(geom=geom_ident)
                    if info["srid"] not in (0, 4326)
                    else sql.SQL("ST_AsGeoJSON({geom})").format(geom=geom_ident)
                )
                base_select = sql.SQL(
                    "SELECT {pk}, {geom_expr}, {columns} FROM {schema}.{table}{where}"
                ).format(
                    pk=sql.Identifier(pk),
                    geom_expr=geom_expr,
                    columns=sql.SQL(", ").join(
                        sql.Identifier(column) for column in info["columns"]
                    ),
                    schema=schema_ident,
                    table=table_ident,
                    where=view_where_sql,
                )
                if request.expected_row_hashes:
                    # Lock candidate rows when the DB role holds UPDATE privilege
                    # (serializing concurrent optimistic-concurrency saves); fall
                    # back cleanly via a savepoint for delete-only roles whose
                    # PostgreSQL grants do not permit SELECT ... FOR UPDATE.
                    cur.execute("SAVEPOINT geolibre_occ_lock")
                    try:
                        lock_query = base_select + sql.SQL(" ORDER BY {pk} FOR UPDATE").format(
                            pk=sql.Identifier(pk)
                        )
                        if view_where_params:
                            cur.execute(lock_query, view_where_params)
                        else:
                            cur.execute(lock_query)
                        selected_rows = cur.fetchall()
                        cur.execute("RELEASE SAVEPOINT geolibre_occ_lock")
                    except Exception as lock_exc:
                        if (
                            getattr(lock_exc, "sqlstate", None) == "42501"
                            or getattr(lock_exc, "pgcode", None) == "42501"
                        ):
                            cur.execute("ROLLBACK TO SAVEPOINT geolibre_occ_lock")
                            cur.execute("RELEASE SAVEPOINT geolibre_occ_lock")
                            if view_where_params:
                                cur.execute(base_select, view_where_params)
                            else:
                                cur.execute(base_select)
                            selected_rows = cur.fetchall()
                        else:
                            raise
                else:
                    if view_where_params:
                        cur.execute(base_select, view_where_params)
                    else:
                        cur.execute(base_select)
                    selected_rows = cur.fetchall()
                existing_rows: dict[Any, tuple[Any, dict[str, Any]]] = {}
                for row in selected_rows:
                    existing_rows[json_safe(row[0])] = (
                        json.loads(row[1]) if row[1] else None,
                        {
                            column: json_safe(value)
                            for column, value in zip(info["columns"], row[2:])
                        },
                    )

                diff = plan_feature_diff(
                    features,
                    primary_key=pk,
                    writable_columns=writable,
                    existing_rows=existing_rows,
                    pk_is_generated=info["pk_is_generated"],
                    insert_explicit_key=True,
                    baseline_keys=request.baseline_keys,
                    capabilities=effective_capabilities,
                    table_label=f"{request.schema_name}.{request.table}",
                )
                submitted_missing_expected_keys: list[Any] = []
                if request.expected_row_hashes:
                    submitted_keys: set[Any] = set()
                    for feature in features:
                        props = feature.get("properties") or {}
                        fkey = props.get(pk)
                        if fkey is None:
                            fkey = feature.get("id")
                        if fkey is not None:
                            submitted_keys.add(fkey)
                            if (
                                fkey not in existing_rows
                                and str(fkey) in request.expected_row_hashes
                            ):
                                submitted_missing_expected_keys.append(fkey)
                    if view is not None and request.baseline_keys:
                        for bkey in request.baseline_keys:
                            if (
                                bkey not in submitted_keys
                                and bkey not in existing_rows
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
                    existing_rows,
                    request.expected_row_hashes,
                    [change.key for change in diff.updates]
                    + list(diff.deletes)
                    + submitted_missing_expected_keys,
                    hash_fn=occ_hash_fn,
                )
                skipped = set(diff.skipped_fields)
                if view is not None and view.own_features_only:
                    skipped.discard(view.creator_column)
                inserted = len(diff.inserts)
                updated = len(diff.updates)

                if view is None:
                    # Pipeline mode batches per-feature statements into fewer
                    # network round trips. Counts follow the chosen branch because
                    # reading rowcount per statement would force a sync each time.
                    # A concurrent delete after the snapshot can therefore make
                    # an UPDATE match zero rows while still counting as updated;
                    # conflict detection is a separate concern (issue #1070).
                    with conn.pipeline():
                        for change in diff.updates:
                            columns = list(change.values)
                            values = [
                                _adapt_pg_value(
                                    psycopg, column, change.values[column], info["column_types"]
                                )
                                for column in columns
                            ]
                            assignments = []
                            params: list[Any] = []
                            if change.geometry_changed:
                                geometry_value = (
                                    json.dumps(change.geometry) if change.geometry else None
                                )
                                assignments.append(
                                    sql.SQL("{col} = ").format(col=geom_ident)
                                    + (
                                        geom_param
                                        if geometry_value is not None
                                        else sql.SQL("NULL")
                                    )
                                )
                                if geometry_value is not None:
                                    params.append(geometry_value)
                            for column, value in zip(columns, values):
                                assignments.append(
                                    sql.SQL("{col} = %s").format(col=sql.Identifier(column))
                                )
                                params.append(value)
                            params.append(change.key)
                            cur.execute(
                                sql.SQL(
                                    "UPDATE {schema}.{table} SET {assignments} WHERE {pk} = %s"
                                ).format(
                                    schema=schema_ident,
                                    table=table_ident,
                                    assignments=sql.SQL(", ").join(assignments),
                                    pk=sql.Identifier(pk),
                                ),
                                params,
                            )
                        for change in diff.inserts:
                            columns = list(change.values)
                            values = [
                                _adapt_pg_value(
                                    psycopg, column, change.values[column], info["column_types"]
                                )
                                for column in columns
                            ]
                            overriding = sql.SQL("")
                            if change.key is not None:
                                columns.append(pk)
                                values.append(change.key)
                                if info["pk_always_identity"]:
                                    overriding = sql.SQL(" OVERRIDING SYSTEM VALUE")
                            column_idents = [geom_ident] + [
                                sql.Identifier(column) for column in columns
                            ]
                            geometry_value = (
                                json.dumps(change.geometry) if change.geometry else None
                            )
                            value_exprs = [
                                geom_param if geometry_value is not None else sql.SQL("NULL")
                            ] + [sql.SQL("%s")] * len(values)
                            params = (
                                [geometry_value] if geometry_value is not None else []
                            ) + values
                            cur.execute(
                                sql.SQL(
                                    "INSERT INTO {schema}.{table} ({columns})"
                                    "{overriding} VALUES ({values})"
                                ).format(
                                    schema=schema_ident,
                                    table=table_ident,
                                    columns=sql.SQL(", ").join(column_idents),
                                    overriding=overriding,
                                    values=sql.SQL(", ").join(value_exprs),
                                ),
                                params,
                            )
                else:
                    assert compiled_view is not None
                    # Saved-view writes skip conn.pipeline() because each
                    # UPDATE/INSERT reads RETURNING {pk} immediately to reject
                    # outside-view targets and collect native keys for the
                    # pre-commit view compliance check.
                    # Refuse explicit-key inserts that target rows already
                    # present outside the view.
                    explicit_insert_keys = [
                        change.key for change in diff.inserts if change.key is not None
                    ]
                    if explicit_insert_keys:
                        cur.execute(
                            sql.SQL(
                                "SELECT {pk} FROM {schema}.{table} WHERE {pk}::text = ANY(%s)"
                            ).format(
                                pk=sql.Identifier(pk),
                                schema=schema_ident,
                                table=table_ident,
                            ),
                            ([str(k) for k in explicit_insert_keys],),
                        )
                        outside_rows = cur.fetchall()
                        if outside_rows:
                            raise HTTPException(
                                status_code=403,
                                detail=(
                                    f"Write rejected: cannot modify feature(s) outside saved view "
                                    f"'{view.name}'."
                                ),
                            )

                    touched_native_keys: list[Any] = []
                    for change in diff.updates:
                        update_values = dict(change.values)
                        if view.own_features_only and not compiled_view.is_exempt:
                            update_values.pop(view.creator_column, None)
                        columns = list(update_values)
                        values = [
                            _adapt_pg_value(
                                psycopg, column, update_values[column], info["column_types"]
                            )
                            for column in columns
                        ]
                        assignments = []
                        params = []
                        if change.geometry_changed:
                            geometry_value = (
                                json.dumps(change.geometry) if change.geometry else None
                            )
                            assignments.append(
                                sql.SQL("{col} = ").format(col=geom_ident)
                                + (geom_param if geometry_value is not None else sql.SQL("NULL"))
                            )
                            if geometry_value is not None:
                                params.append(geometry_value)
                        for column, value in zip(columns, values):
                            assignments.append(
                                sql.SQL("{col} = %s").format(col=sql.Identifier(column))
                            )
                            params.append(value)
                        params.append(change.key)
                        if compiled_view.clause is not None:
                            update_stmt = sql.SQL(
                                "UPDATE {schema}.{table} SET {assignments} "
                                "WHERE {pk} = %s AND ({view_clause}) RETURNING {pk}"
                            ).format(
                                schema=schema_ident,
                                table=table_ident,
                                assignments=sql.SQL(", ").join(assignments),
                                pk=sql.Identifier(pk),
                                view_clause=compiled_view.clause,
                            )
                            params.extend(compiled_view.params)
                        else:
                            update_stmt = sql.SQL(
                                "UPDATE {schema}.{table} SET {assignments} "
                                "WHERE {pk} = %s RETURNING {pk}"
                            ).format(
                                schema=schema_ident,
                                table=table_ident,
                                assignments=sql.SQL(", ").join(assignments),
                                pk=sql.Identifier(pk),
                            )
                        cur.execute(update_stmt, params)
                        returned = cur.fetchone()
                        if returned is None:
                            raise HTTPException(
                                status_code=403,
                                detail=(
                                    f"Cannot update feature '{change.key}' outside saved view "
                                    f"'{view.name}'."
                                ),
                            )
                        raw_pk = (
                            bytes(returned[0])
                            if isinstance(returned[0], memoryview)
                            else returned[0]
                        )
                        touched_native_keys.append(raw_pk)

                    for change in diff.inserts:
                        insert_values = dict(change.values)
                        if view.own_features_only and caller is not None:
                            if not compiled_view.is_exempt:
                                insert_values[view.creator_column] = caller.user
                            elif insert_values.get(view.creator_column) is None:
                                insert_values[view.creator_column] = caller.user
                        columns = list(insert_values)
                        values = [
                            _adapt_pg_value(
                                psycopg, column, insert_values[column], info["column_types"]
                            )
                            for column in columns
                        ]
                        overriding = sql.SQL("")
                        if change.key is not None:
                            columns.append(pk)
                            values.append(change.key)
                            if info["pk_always_identity"]:
                                overriding = sql.SQL(" OVERRIDING SYSTEM VALUE")
                        column_idents = [geom_ident] + [
                            sql.Identifier(column) for column in columns
                        ]
                        geometry_value = json.dumps(change.geometry) if change.geometry else None
                        value_exprs = [
                            geom_param if geometry_value is not None else sql.SQL("NULL")
                        ] + [sql.SQL("%s")] * len(values)
                        params = ([geometry_value] if geometry_value is not None else []) + values
                        cur.execute(
                            sql.SQL(
                                "INSERT INTO {schema}.{table} ({columns})"
                                "{overriding} VALUES ({values}) RETURNING {pk}"
                            ).format(
                                schema=schema_ident,
                                table=table_ident,
                                columns=sql.SQL(", ").join(column_idents),
                                overriding=overriding,
                                values=sql.SQL(", ").join(value_exprs),
                                pk=sql.Identifier(pk),
                            ),
                            params,
                        )
                        returned = cur.fetchone()
                        if returned is None:
                            raise HTTPException(
                                status_code=403,
                                detail=(
                                    f"Write rejected: inserted feature could not be verified "
                                    f"against saved view '{view.name}'."
                                ),
                            )
                        raw_pk = (
                            bytes(returned[0])
                            if isinstance(returned[0], memoryview)
                            else returned[0]
                        )
                        touched_native_keys.append(raw_pk)

                    # Verify every inserted or updated row satisfies the saved
                    # view's full SQL predicate (attribute + spatial + creator)
                    # before committing. Native primary keys are matched without
                    # text casting so bytea/custom types cannot miss rows, and
                    # any missing verification row fails closed.
                    if touched_native_keys and compiled_view.clause is not None:
                        unique_touched = list(dict.fromkeys(touched_native_keys))
                        cur.execute(
                            sql.SQL(
                                "SELECT {pk}, COALESCE(({view_clause}), FALSE) "
                                "FROM {schema}.{table} "
                                "WHERE {pk} = ANY(%s)"
                            ).format(
                                pk=sql.Identifier(pk),
                                view_clause=compiled_view.clause,
                                schema=schema_ident,
                                table=table_ident,
                            ),
                            (*compiled_view.params, unique_touched),
                        )
                        verified_rows = cur.fetchall()
                        verified_map = {
                            (bytes(row[0]) if isinstance(row[0], memoryview) else row[0]): bool(
                                row[1]
                            )
                            for row in verified_rows
                        }
                        violations = [
                            key for key in unique_touched if not verified_map.get(key, False)
                        ]
                        if violations:
                            sample = ", ".join(str(json_safe(k)) for k in violations[:5])
                            raise HTTPException(
                                status_code=403,
                                detail=(
                                    f"Write rejected: feature(s) {sample} would fall outside "
                                    f"saved view '{view.name}'."
                                ),
                            )

                to_delete = diff.deletes
                deleted = 0
                if to_delete:
                    # Text comparison matches the JSON-safe keys emitted by
                    # /read for common integer, text, uuid, numeric, and date
                    # keys. Timestamp and floating-point textual formatting
                    # can differ between Python and Postgres, causing those
                    # uncommon key types' deletes to match no rows.
                    if compiled_view is not None and compiled_view.clause is not None:
                        cur.execute(
                            sql.SQL(
                                "DELETE FROM {schema}.{table} "
                                "WHERE {pk}::text = ANY(%s) AND ({view_clause})"
                            ).format(
                                schema=schema_ident,
                                table=table_ident,
                                pk=sql.Identifier(pk),
                                view_clause=compiled_view.clause,
                            ),
                            ([str(value) for value in to_delete], *compiled_view.params),
                        )
                        deleted = cur.rowcount
                        if deleted < len(to_delete):
                            cur.execute(
                                sql.SQL(
                                    "SELECT {pk} FROM {schema}.{table} WHERE {pk}::text = ANY(%s)"
                                ).format(
                                    pk=sql.Identifier(pk),
                                    schema=schema_ident,
                                    table=table_ident,
                                ),
                                ([str(value) for value in to_delete],),
                            )
                            remaining_outside = cur.fetchall()
                            if remaining_outside:
                                assert view is not None
                                raise HTTPException(
                                    status_code=403,
                                    detail=(
                                        f"Cannot delete feature(s) outside saved view "
                                        f"'{view.name}'."
                                    ),
                                )
                    else:
                        cur.execute(
                            sql.SQL(
                                "DELETE FROM {schema}.{table} WHERE {pk}::text = ANY(%s)"
                            ).format(
                                schema=schema_ident,
                                table=table_ident,
                                pk=sql.Identifier(pk),
                            ),
                            ([str(value) for value in to_delete],),
                        )
                        deleted = cur.rowcount
            conn.commit()
        except HTTPException:
            _safe_rollback(conn)
            raise
        except Exception as exc:  # noqa: BLE001 - surface a stable, scrubbed error
            _safe_rollback(conn)
            # No logger.exception here: a traceback could embed the raw DSN
            # (e.g. a connection failure mid-commit), and this module promises
            # credentials never reach the logs. Log the scrubbed message only.
            logger.error(
                "PostGIS write-back to %s.%s failed: %s",
                request.schema_name,
                request.table,
                scrub_secrets(str(exc)),
            )
            raise HTTPException(
                status_code=400,
                detail=f"Write-back failed: {scrub_secrets(str(exc))}",
            ) from exc

    messages = [
        f"Saved {len(features)} feature(s) to {request.schema_name}.{request.table} "
        f"({inserted} inserted, {updated} updated, {deleted} deleted)"
    ]
    if skipped:
        messages.append("Skipped fields without a matching column: " + ", ".join(sorted(skipped)))

    return {
        "schema": request.schema_name,
        "table": request.table,
        "feature_count": len(features),
        "inserted": inserted,
        "updated": updated,
        "deleted": deleted,
        "messages": messages,
        # Structured list of the editor-added fields that had no matching
        # column, so clients can build their own (translated) warning instead
        # of parsing the prose in `messages`.
        "skipped_fields": sorted(skipped),
    }
