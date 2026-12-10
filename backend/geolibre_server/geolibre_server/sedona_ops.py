"""Spatial SQL via SedonaDB (``apache-sedona[db]``), framework-free.

SedonaDB is the single-node, Rust (Apache DataFusion + Arrow) engine of the
Apache Sedona project, exposed to Python by ``pip install "apache-sedona[db]"``.
This module is the sidecar twin of the browser CereusDB engine (a WebAssembly
build of the same SedonaDB core): both register each loaded layer as a named
view, run one SQL statement, and return rows (geometry rendered as WKT) plus a
GeoJSON FeatureCollection when the result carries a geometry column.

Like :mod:`geolibre_server.vector_ops`, it has **no FastAPI dependency** so the
HTTP boundary (``app/sql.py``) stays a thin wrapper that maps the exceptions
below to status codes. SedonaDB is imported lazily so ``/sql/status`` can report
``available: false`` when the optional ``sedona`` extra is not installed.
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import math
import os
import re
import threading
from typing import Any, Optional

logger = logging.getLogger(__name__)

WGS84 = "EPSG:4326"

# Wall-clock budget for a single SQL statement (execute + materialise). Mirrors
# the PostGIS ``_STATEMENT_TIMEOUT_MS`` so both engines expose a consistent cap.
# Uses ``concurrent.futures`` rather than SedonaDB/DataFusion session config
# because the Rust engine exposes no timeout knob to Python today.
_STATEMENT_TIMEOUT_MS = 60_000

# Layer/view names must be plain SQL identifiers. The frontend already sanitises
# them, but `/sql/run` is an HTTP boundary that can be called directly, so the
# name is validated again here before it reaches ``to_view`` (defence in depth).
_SAFE_VIEW_NAME = re.compile(r"^[a-z_][a-z0-9_]*$")

# Cap the per-layer input size so a very large layer cannot exhaust memory while
# being materialised into a SedonaDB view. The sidecar maps SqlInputTooLarge to
# HTTP 413. Mirrors vector_ops.MAX_FEATURES.
MAX_FEATURES = 50_000


class SqlInputTooLarge(ValueError):
    """Raised when a registered layer exceeds :data:`MAX_FEATURES`.

    A :class:`ValueError` subclass so generic callers treat it as bad input,
    while the sidecar can catch it specifically to return HTTP 413.
    """


class SqlTimeout(Exception):
    """Raised when a SQL statement exceeds :data:`_STATEMENT_TIMEOUT_MS`."""


class SqlBusyError(Exception):
    """Raised when all concurrent SedonaDB query slots are currently occupied."""


def _read_max_concurrent_queries() -> int:
    raw = os.environ.get("GEOLIBRE_SQL_MAX_CONCURRENT", "4").strip()
    try:
        value = int(raw)
    except ValueError:
        logger.warning(
            "Invalid GEOLIBRE_SQL_MAX_CONCURRENT=%r; falling back to default 4",
            raw,
        )
        return 4
    if value < 1:
        logger.warning(
            "Invalid GEOLIBRE_SQL_MAX_CONCURRENT=%r; must be >= 1, falling back to default 4",
            raw,
        )
        return 4
    return value


# Bound concurrent SedonaDB Rust executions across the sidecar (configured via
# GEOLIBRE_SQL_MAX_CONCURRENT, default 4). Because the Rust engine exposes no
# query cancellation API, a slow or hung statement keeps holding its semaphore
# slot past _STATEMENT_TIMEOUT_MS until the background worker finishes; once
# all slots are held, new /sql/run requests return HTTP 429 until a worker
# completes or the sidecar restarts.
_MAX_CONCURRENT_QUERIES = _read_max_concurrent_queries()
_QUERY_SEMAPHORE = threading.BoundedSemaphore(_MAX_CONCURRENT_QUERIES)
_QUERY_EXECUTOR_LOCK = threading.Lock()
_QUERY_EXECUTOR: concurrent.futures.ThreadPoolExecutor | None = None


def _get_query_executor() -> concurrent.futures.ThreadPoolExecutor:
    """Return the shared bounded thread pool for SedonaDB executions."""
    global _QUERY_EXECUTOR
    with _QUERY_EXECUTOR_LOCK:
        if _QUERY_EXECUTOR is None:
            _QUERY_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
                max_workers=_MAX_CONCURRENT_QUERIES,
                thread_name_prefix="sedona-sql",
            )
        return _QUERY_EXECUTOR


def _import_sedona() -> Any:
    """Import the SedonaDB Python module, raising ImportError if it is missing."""
    import sedona.db  # noqa: PLC0415

    return sedona.db


def sedonadb_import_error() -> Optional[str]:
    """Return the SedonaDB import error message, or None if it imports cleanly.

    Lets ``/sql/status`` log *why* the runtime is unavailable (a missing package
    vs. a subtler failure such as a compiled-extension ABI mismatch) instead of
    a generic "unavailable".
    """
    try:
        _import_sedona()
        return None
    except Exception as exc:  # noqa: BLE001 - report any import failure
        return str(exc)


def _json_safe(value: Any) -> Any:
    """Coerce a pandas/numpy cell value into a JSON-serialisable scalar.

    Mirrors the browser engine's ``normalizeValue``: NaN/inf become ``None``,
    numpy scalars unwrap to Python scalars, and date-like values serialise to
    ISO strings. Anything else falls back to ``str`` so the response always
    encodes cleanly.
    """
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (str, int)):
        return value
    # numpy scalar (np.int64, np.float64, ...): unwrap to a native Python scalar.
    item = getattr(value, "item", None)
    if callable(item):
        try:
            unwrapped = value.item()
        except Exception:  # noqa: BLE001 - fall through to the generic paths
            unwrapped = None
        if isinstance(unwrapped, float):
            return unwrapped if math.isfinite(unwrapped) else None
        if isinstance(unwrapped, (str, int, bool)) or unwrapped is None:
            return unwrapped
    # pandas Timestamp / datetime / date.
    isoformat = getattr(value, "isoformat", None)
    if callable(isoformat):
        return value.isoformat()
    return str(value)


def _is_missing(value: Any) -> bool:
    """True for None or a NaN float (a missing geometry or attribute cell)."""
    return value is None or (isinstance(value, float) and math.isnan(value))


_FORBIDDEN_FILE_TABLE_FUNCTIONS = re.compile(
    r"\b(?:read_\w*|parquet_\w*|csv_\w*|st_read\w*|iceberg_\w*|sniff_csv|glob)\s*\(",
    re.IGNORECASE,
)
_ALLOWED_LEADING_KEYWORDS = frozenset({"SELECT", "WITH", "VALUES", "EXPLAIN"})


def _strip_sql_comments_and_strings(sql: str) -> tuple[str, bool]:
    """Return SQL with comments stripped and string literals blanked, plus multi-stmt flag."""
    out: list[str] = []
    i = 0
    n = len(sql)
    saw_semicolon = False
    has_trailing_after_semicolon = False
    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        # Single-line comment
        if ch == "-" and nxt == "-":
            i += 2
            while i < n and sql[i] != "\n":
                i += 1
            out.append(" ")
            continue
        # Block comment
        if ch == "/" and nxt == "*":
            i += 2
            depth = 1
            while i < n and depth > 0:
                if sql[i] == "/" and i + 1 < n and sql[i + 1] == "*":
                    depth += 1
                    i += 2
                elif sql[i] == "*" and i + 1 < n and sql[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            out.append(" ")
            continue
        # Prefixed single-quoted string literal (e.g. E'...', X'...', B'...', R'...')
        if (
            ch in {"E", "e", "X", "x", "B", "b", "R", "r"}
            and i + 1 < n
            and sql[i + 1] == "'"
            and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_$"))
        ):
            if ch in {"E", "e"}:
                raise ValueError(
                    "Escape-prefixed string literals are not supported in Sedona SQL queries."
                )
            if saw_semicolon:
                has_trailing_after_semicolon = True
            i += 2
            while i < n:
                if sql[i] == "'" and i + 1 < n and sql[i + 1] == "'":
                    i += 2
                elif sql[i] == "'":
                    i += 1
                    break
                else:
                    i += 1
            out.append("''")
            continue
        # Dollar-quoted string literal ($$...$$ or $tag$...$tag$)
        if ch == "$" and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_$")):
            tag_match = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", sql[i:])
            if tag_match:
                if saw_semicolon:
                    has_trailing_after_semicolon = True
                tag = tag_match.group(0)
                end_pos = sql.find(tag, i + len(tag))
                if end_pos == -1:
                    raise ValueError("Unterminated dollar-quoted string literal in Sedona SQL.")
                i = end_pos + len(tag)
                out.append("''")
                continue
        # Single-quoted string literal
        if ch == "'":
            if saw_semicolon:
                has_trailing_after_semicolon = True
            i += 1
            while i < n:
                if sql[i] == "'" and i + 1 < n and sql[i + 1] == "'":
                    i += 2
                elif sql[i] == "'":
                    i += 1
                    break
                else:
                    i += 1
            out.append("''")
            continue
        # Double-quoted or backtick-quoted identifier
        if ch in {'"', "`"}:
            quote = ch
            if saw_semicolon:
                has_trailing_after_semicolon = True
            i += 1
            start = i
            while i < n:
                if sql[i] == quote and i + 1 < n and sql[i + 1] == quote:
                    i += 2
                elif sql[i] == quote:
                    end = i
                    i += 1
                    break
                else:
                    i += 1
            else:
                end = n
            ident = sql[start:end]
            # Mark path-like quoted identifiers (containing /, \, or .) so
            # FROM/JOIN checks reject file table references like "/etc/passwd",
            # `/tmp/private.parquet`, or "data.parquet" while still allowing
            # ordinary quoted layer names.
            if "/" in ident or "\\" in ident or "." in ident:
                out.append('"/"')
            else:
                out.append('""')
            continue
        if ch == ";":
            if saw_semicolon:
                has_trailing_after_semicolon = True
            saw_semicolon = True
            out.append(";")
            i += 1
            continue
        if saw_semicolon and not ch.isspace():
            has_trailing_after_semicolon = True
        out.append(ch)
        i += 1
    return "".join(out), has_trailing_after_semicolon


_CLAUSE_END_KEYWORDS = frozenset(
    {
        "WHERE",
        "GROUP",
        "HAVING",
        "ORDER",
        "LIMIT",
        "OFFSET",
        "FETCH",
        "UNION",
        "INTERSECT",
        "EXCEPT",
        "WINDOW",
        "QUALIFY",
        "VALUES",
        "SELECT",
        "WITH",
    }
)


_SAFE_TABLE_FUNCTIONS = frozenset({"UNNEST", "GENERATE_SERIES", "RANGE"})


def _has_string_table_reference(stripped_sql: str) -> bool:
    """Return True if a file-path literal or disallowed table function appears in FROM/JOIN."""
    # Tokenize words (including `$` allowed by DataFusion identifiers), blanked
    # single-quoted strings (''), path-like quoted identifiers ("/"), plain
    # quoted identifiers (""), commas, dots, and parentheses.
    tokens = re.findall(r"''|\"/\"|\"\"|[A-Za-z_][A-Za-z0-9_$]*|[(),.]", stripped_sql)
    depth = 0
    # Maps paren depth -> state of the FROM/JOIN clause active at that depth:
    # - "expect": expecting a table reference next
    # - "after_table": just read a table identifier (a following `.` continues it,
    #   and a following `(` means a table-valued function call)
    # - "rest": inside alias or ON/USING clause until `,` or clause end
    from_depths: dict[int, str] = {}
    last_table_tok: dict[int, str] = {}
    # Depths that contain a query (top-level depth 0 or a parenthesized SELECT),
    # so function-argument FROM syntax such as TRIM(' ' FROM ' abc ') or
    # EXTRACT(YEAR FROM '2020-01-01'::date) is not mistaken for a FROM clause.
    query_depths: set[int] = {0}
    prev_tok = ""
    prev_upper = ""
    n_tokens = len(tokens)
    for idx, tok in enumerate(tokens):
        upper = tok.upper()
        next_tok = tokens[idx + 1] if idx + 1 < n_tokens else ""
        if tok == "(":
            if from_depths.get(depth) == "after_table":
                fn_name = last_table_tok.get(depth, "").upper()
                if fn_name not in _SAFE_TABLE_FUNCTIONS:
                    return True
            was_expecting = from_depths.get(depth) == "expect"
            if depth in from_depths:
                from_depths[depth] = "rest"
            depth += 1
            if was_expecting:
                # Could be a parenthesized table/join (e.g. FROM ('/etc/passwd'))
                # or a derived subquery (FROM (SELECT ...)). If SELECT/WITH/VALUES
                # follows, _CLAUSE_END_KEYWORDS clears this inner depth while
                # keeping the outer FROM depth active.
                from_depths[depth] = "expect"
            prev_tok, prev_upper = tok, upper
            continue
        if tok == ")":
            from_depths.pop(depth, None)
            last_table_tok.pop(depth, None)
            query_depths.discard(depth)
            depth = max(0, depth - 1)
            prev_tok, prev_upper = tok, upper
            continue
        if upper == "SELECT":
            query_depths.add(depth)
        if upper == "JOIN" or (upper == "FROM" and depth in query_depths):
            from_depths[depth] = "expect"
            prev_tok, prev_upper = tok, upper
            continue
        if upper == "TABLE" and prev_upper in {
            "",
            "(",
            "UNION",
            "INTERSECT",
            "EXCEPT",
            "ALL",
            "DISTINCT",
        }:
            from_depths[depth] = "expect"
            prev_tok, prev_upper = tok, upper
            continue
        if depth not in from_depths:
            prev_tok, prev_upper = tok, upper
            continue
        if tok == ",":
            from_depths[depth] = "expect"
            prev_tok, prev_upper = tok, upper
            continue
        if tok == ".":
            if from_depths[depth] == "after_table":
                from_depths[depth] = "expect"
            prev_tok, prev_upper = tok, upper
            continue
        if (
            upper in _CLAUSE_END_KEYWORDS
            and prev_tok != "."
            and prev_upper != "AS"
            and next_tok != ","
        ):
            from_depths.pop(depth, None)
            last_table_tok.pop(depth, None)
            prev_tok, prev_upper = tok, upper
            continue
        if tok in {"''", '"/"'} and from_depths[depth] == "expect":
            return True
        if upper in {"ONLY", "LATERAL"} and from_depths[depth] == "expect":
            prev_tok, prev_upper = tok, upper
            continue
        if from_depths[depth] == "expect":
            from_depths[depth] = "after_table"
            last_table_tok[depth] = tok
        else:
            from_depths[depth] = "rest"
        prev_tok, prev_upper = tok, upper
    return False


def _validate_read_only_sql(sql: str) -> None:
    """Ensure only a single read-only query statement is executed on SedonaDB."""
    stripped, has_multiple = _strip_sql_comments_and_strings(sql)
    if has_multiple:
        raise ValueError("Only a single SQL statement is allowed.")
    tokens = re.findall(r"[A-Za-z_][A-Za-z0-9_]*", stripped)
    if not tokens:
        raise ValueError("A SQL statement is required.")
    first = tokens[0].upper()
    if first not in _ALLOWED_LEADING_KEYWORDS:
        raise ValueError("Only read-only SELECT, WITH, VALUES, or EXPLAIN queries are supported.")
    if first == "EXPLAIN":
        idx = 1
        while idx < len(tokens) and tokens[idx].upper() in {"ANALYZE", "VERBOSE", "FORMAT"}:
            idx += 2 if tokens[idx].upper() == "FORMAT" else 1
        if idx >= len(tokens) or tokens[idx].upper() not in {"SELECT", "WITH", "VALUES"}:
            raise ValueError(
                "EXPLAIN is only allowed for read-only SELECT, WITH, or VALUES queries."
            )
    if _FORBIDDEN_FILE_TABLE_FUNCTIONS.search(stripped):
        raise ValueError("Direct filesystem table functions are not allowed in Sedona SQL.")
    if _has_string_table_reference(stripped):
        raise ValueError("Direct file paths in FROM/JOIN clauses are not allowed in Sedona SQL.")


def run_sql(sql: str, layers: Optional[list[dict]] = None) -> dict:
    """Run a single spatial SQL statement against the registered layers.

    Each entry in ``layers`` is ``{"name": <view name>, "geojson": <FeatureCollection>}``.
    The ``name`` is used verbatim as the SedonaDB view name, so the caller is
    responsible for sending SQL-safe identifiers (the frontend reuses the same
    sanitised table names it shows the user).

    Args:
        sql: The SQL statement to execute (a single statement).
        layers: Layers to expose as named views; entries without features are
            skipped.

    Returns:
        A dict matching the frontend ``SqlQueryResult`` shape:
        ``{"columns": [...], "rows": [...], "geometry_column": str | None,
        "geojson": FeatureCollection | None}``. Geometry is rendered as WKT in
        ``rows`` and as GeoJSON in ``geojson``.

    Raises:
        SqlBusyError: All concurrent SedonaDB query slots are currently busy.
        SqlInputTooLarge: A layer or the query result exceeds :data:`MAX_FEATURES`.
        SqlTimeout: The query exceeded :data:`_STATEMENT_TIMEOUT_MS`.
        ValueError: Invalid input.
        Exception: Whatever SedonaDB raises for an invalid SQL statement.
    """
    _validate_read_only_sql(sql)
    sem = _QUERY_SEMAPHORE
    if not sem.acquire(blocking=False):
        raise SqlBusyError("Too many spatial SQL queries are currently running; try again shortly.")
    connection: Any = None
    future: concurrent.futures.Future[Any] | None = None
    try:
        sedona_db = _import_sedona()
        import geopandas as gpd  # noqa: PLC0415

        connection = sedona_db.connect()
        for layer in layers or []:
            name = str(layer.get("name") or "").strip()
            geojson = layer.get("geojson")
            if not name or not geojson:
                continue
            if not _SAFE_VIEW_NAME.match(name):
                raise ValueError(f"Invalid layer name: {name!r}")
            features = geojson.get("features") or []
            if len(features) > MAX_FEATURES:
                raise SqlInputTooLarge(f"Layer '{name}' exceeds the {MAX_FEATURES}-feature limit")
            if not features:
                # An empty layer registers no usable view; skip it rather than
                # fail the whole query (from_features rejects an empty list).
                continue
            gdf = gpd.GeoDataFrame.from_features(features, crs=WGS84)
            connection.create_data_frame(gdf).to_view(name)

        timeout_secs = _STATEMENT_TIMEOUT_MS / 1000

        def _execute():
            r = connection.sql(sql)
            r = r.limit(MAX_FEATURES + 1)
            return r.to_pandas()

        future = _get_query_executor().submit(_execute)
        try:
            frame = future.result(timeout=timeout_secs)
        except concurrent.futures.TimeoutError:
            # The Rust engine exposes no way to interrupt an in-flight query,
            # so the statement runs to completion and the ``finally`` block
            # below defers closing the connection and releasing the concurrency
            # slot until it actually finishes.
            logger.warning(
                "SedonaDB SQL query exceeded %ds timeout; concurrency slot remains "
                "held until the background worker finishes",
                int(timeout_secs),
            )
            raise SqlTimeout(f"Spatial SQL timed out after {int(timeout_secs)} seconds") from None
        if len(frame) > MAX_FEATURES:
            # Input registration already caps each layer, but a query can still
            # expand rows (cross joins, generate_series, etc.). Bound the
            # response the same way vector/PostGIS paths bound payloads.
            raise SqlInputTooLarge(f"Query result exceeds the {MAX_FEATURES}-feature limit")
        columns = [str(column) for column in frame.columns]

        geometry_column: Optional[str] = None
        if isinstance(frame, gpd.GeoDataFrame):
            try:
                geometry_column = frame.geometry.name
            except Exception:  # noqa: BLE001 - no active geometry column
                geometry_column = None

        geojson_out: Optional[dict] = None
        if geometry_column is not None:
            # GeoPandas only emits valid GeoJSON in WGS84; reproject if needed.
            gdf_out = frame
            if gdf_out.crs is not None and gdf_out.crs.to_epsg() != 4326:
                gdf_out = gdf_out.to_crs(WGS84)
            geojson_out = json.loads(gdf_out.to_json())

        rows: list[dict] = []
        for record in frame.to_dict(orient="records"):
            row: dict[str, Any] = {}
            for column in columns:
                value = record.get(column)
                if column == geometry_column:
                    # Render geometry as WKT for the grid (the GeoJSON path
                    # carries the real geometry); a null geometry stays null.
                    row[column] = None if _is_missing(value) else value.wkt
                else:
                    row[column] = _json_safe(value)
            rows.append(row)

        return {
            "columns": columns,
            "rows": rows,
            "geometry_column": geometry_column,
            "geojson": geojson_out,
        }
    finally:
        # SedonaDB connections are Rust-backed; release promptly rather than
        # waiting on GC. Tolerate bindings that expose no close(). Release the
        # concurrency slot only after the worker finishes and closes its
        # connection so timed-out queries remain counted against the cap.
        def _cleanup(*_args: object) -> None:
            if connection is not None:
                close = getattr(connection, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception:  # noqa: BLE001 - best-effort cleanup
                        # A failed close can strand Rust-backed resources, so give
                        # operators a signal. The SQL text is deliberately omitted.
                        logger.warning("Failed to close the SedonaDB connection", exc_info=True)
            sem.release()

        if future is not None:
            future.add_done_callback(_cleanup)
        else:
            _cleanup()
