"""Reactive layer derivation DAG execution for ``geolibre run``."""

from __future__ import annotations

import copy
import datetime
import decimal
import json
import math
import re
import sqlite3
import warnings
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..project import VECTOR_TOOL_LAYER_PARAM_KEYS as _VECTOR_TOOL_LAYER_PARAM_KEYS

# Mirrors RESERVED_SQL_TABLE_NAMES in packages/core/src/reactive-dataflow.ts.
_RESERVED_SQL_TABLE_NAMES = frozenset(
    {
        "all",
        "analyse",
        "analyze",
        "and",
        "any",
        "array",
        "as",
        "asc",
        "asymmetric",
        "both",
        "case",
        "cast",
        "check",
        "collate",
        "column",
        "constraint",
        "create",
        "default",
        "deferrable",
        "desc",
        "describe",
        "distinct",
        "do",
        "else",
        "end",
        "except",
        "false",
        "fetch",
        "for",
        "foreign",
        "from",
        "grant",
        "group",
        "having",
        "in",
        "initially",
        "intersect",
        "into",
        "lateral",
        "leading",
        "limit",
        "not",
        "null",
        "offset",
        "on",
        "only",
        "or",
        "order",
        "pivot",
        "placing",
        "primary",
        "qualify",
        "references",
        "returning",
        "select",
        "show",
        "some",
        "symmetric",
        "table",
        "then",
        "to",
        "trailing",
        "true",
        "union",
        "unique",
        "using",
        "variadic",
        "when",
        "where",
        "window",
        "with",
        "anti",
        "asof",
        "by",
        "glob",
        "ilike",
        "like",
        "macro",
        "map",
        "positional",
        "semi",
        "struct",
        "summarize",
        "try_cast",
        "unpivot",
        "values",
        "virtual",
    }
)

_SQL_PARAM_PLACEHOLDER_RE = re.compile(
    r"\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]{0,63})(?:\.(start|end))?\s*\}\}"
)
_SQL_IDENTIFIER_CLEAN_RE = re.compile(r"[^a-z0-9]+")
_SQL_FORBIDDEN_LEADING_RE = re.compile(
    r"^\s*(?:create|drop|alter|insert|update|delete|attach|detach|copy|pragma|call|load|install|export|import|vacuum|checkpoint)\b",
    re.IGNORECASE,
)


def _sanitize_sql_table_name(layer_name: str, layer_id: str) -> str:
    """Compute a deterministic SQL table identifier matching ``@geolibre/core``."""
    base = _SQL_IDENTIFIER_CLEAN_RE.sub("_", layer_name.strip().lower()).strip("_")
    if not base:
        cleaned_id = re.sub(r"[^a-z0-9]+", "_", layer_id, flags=re.IGNORECASE)
        return f"layer_{cleaned_id}"
    if not re.match(r"^[a-z_]", base) or base in _RESERVED_SQL_TABLE_NAMES:
        return f"t_{base}"
    return base


def assign_sql_table_names(
    layers: list[dict[str, Any]],
    *,
    exclude_layer_id: str | None = None,
) -> list[tuple[dict[str, Any], str]]:
    """Assign unique SQL table names to vector layers matching ``assignSqlTableNames``.

    Includes active derived layers even before they have inline ``geojson`` so
    SQL table aliases remain stable between dependency planning and execution.
    """
    assigned: list[tuple[dict[str, Any], str]] = []
    used: set[str] = set()
    for layer in layers:
        if not isinstance(layer, dict):
            continue
        lid = layer.get("id")
        if exclude_layer_id is not None and lid == exclude_layer_id:
            continue
        geojson = layer.get("geojson")
        has_features = isinstance(geojson, dict) and isinstance(geojson.get("features"), list)
        derivation = layer.get("derivation")
        is_active_derived = (
            isinstance(derivation, dict) and derivation.get("autoUpdate") is not False
        )
        if not (has_features or is_active_derived):
            continue
        base = _sanitize_sql_table_name(str(layer.get("name") or ""), str(lid or ""))
        table_name = base
        suffix = 2
        while table_name in used:
            table_name = f"{base}_{suffix}"
            suffix += 1
        used.add(table_name)
        assigned.append((layer, table_name))
    return assigned


def _lex_sql_spans(sql: str) -> list[tuple[str, str]]:
    """Split SQL into ``(kind, text)`` spans: ``code``, ``single``, ``double``, ``comment``."""
    spans: list[tuple[str, str]] = []
    n = len(sql)
    i = 0
    code_start = 0

    def flush_code(end: int) -> None:
        if end > code_start:
            spans.append(("code", sql[code_start:end]))

    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if ch == "-" and nxt == "-":
            flush_code(i)
            j = sql.find("\n", i + 2)
            end = n if j == -1 else j + 1
            spans.append(("comment", sql[i:end]))
            i = end
            code_start = i
            continue
        if ch == "/" and nxt == "*":
            flush_code(i)
            j = sql.find("*/", i + 2)
            end = n if j == -1 else j + 2
            spans.append(("comment", sql[i:end]))
            i = end
            code_start = i
            continue
        if ch == "'":
            flush_code(i)
            j = i + 1
            while j < n:
                if sql[j] == "'":
                    if j + 1 < n and sql[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            spans.append(("single", sql[i:j]))
            i = j
            code_start = i
            continue
        if ch == '"':
            flush_code(i)
            j = i + 1
            while j < n:
                if sql[j] == '"':
                    if j + 1 < n and sql[j + 1] == '"':
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            spans.append(("double", sql[i:j]))
            i = j
            code_start = i
            continue
        i += 1
    flush_code(n)
    return spans


def _sql_quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _sql_quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def interpolate_sql_parameters(
    sql: str,
    effective_params: dict[str, Any],
    app_params_by_id: dict[str, dict[str, Any]],
) -> str:
    """Substitute ``{{param_id}}`` placeholders with safely escaped SQL literals."""

    def _replace_match(match: re.Match[str]) -> str:
        pid = match.group(1)
        subfield = match.group(2)
        if pid not in effective_params and pid not in app_params_by_id:
            return match.group(0)
        param_def = app_params_by_id.get(pid)
        value = effective_params.get(pid, param_def.get("value") if param_def else None)
        param_type = param_def.get("type") if isinstance(param_def, dict) else None

        if param_type == "aoi":
            if value is None:
                return "NULL"
            return _sql_quote_literal(json.dumps(value))
        if param_type == "date-range" or (
            isinstance(value, (list, tuple)) and len(value) == 2 and subfield in ("start", "end")
        ):
            if not isinstance(value, (list, tuple)) or len(value) != 2:
                raise ValueError(f"Date-range parameter '{pid}' must be a [start, end] pair.")
            chosen = value[1] if subfield == "end" else value[0]
            return _sql_quote_literal(str(chosen))
        if isinstance(value, bool):
            return "TRUE" if value else "FALSE"
        if isinstance(value, (int, float)):
            if not math.isfinite(value):
                raise ValueError(f"Parameter '{pid}' has a non-finite numeric value.")
            return f"({value})" if value < 0 else str(value)
        if value is None:
            return "NULL"
        return _sql_quote_literal(str(value))

    out: list[str] = []
    for kind, text in _lex_sql_spans(sql):
        if kind != "code":
            out.append(text)
        else:
            out.append(_SQL_PARAM_PLACEHOLDER_RE.sub(_replace_match, text))
    return "".join(out)


_SQL_FROM_TERMINATORS = frozenset(
    {
        "where",
        "group",
        "order",
        "having",
        "limit",
        "offset",
        "fetch",
        "union",
        "except",
        "intersect",
        "window",
        "qualify",
        "select",
        "set",
        "values",
        "returning",
        "on",
        "using",
        "join",
        "inner",
        "left",
        "right",
        "full",
        "cross",
        "natural",
        "semi",
        "anti",
        "positional",
        "asof",
    }
)

_SQL_SUBQUERY_LEADERS = frozenset(
    {
        "from",
        "join",
        "in",
        "exists",
        "any",
        "all",
        "some",
        "union",
        "except",
        "intersect",
        "as",
        "on",
        "where",
        "and",
        "or",
        "not",
        "select",
        "case",
        "when",
        "then",
        "else",
        "having",
        "values",
        "lateral",
    }
)


def _extract_sql_relation_names(sql: str) -> set[str]:
    """Extract lowercased table names appearing in FROM, JOIN, and comma-FROM lists.

    Mirrors ``extractSqlRelationIdentifiers`` in
    ``packages/core/src/reactive-dataflow.ts``, handling comma-separated FROM
    lists (e.g. ``FROM a AS x, b``), schema qualification, subqueries, and
    ignoring ``FROM`` inside function calls such as ``EXTRACT(YEAR FROM col)``.
    """
    tokens: list[tuple[str, str]] = []
    for kind, text in _lex_sql_spans(sql):
        if kind == "double":
            unquoted = text[1:-1].replace('""', '"').lower()
            if unquoted:
                tokens.append(("quoted", unquoted))
            continue
        if kind != "code":
            continue
        for match in re.finditer(r"[a-zA-Z_][a-zA-Z0-9_$]*|[(),.;]", text):
            raw = match.group(0)
            if len(raw) == 1 and raw in "(),.;":
                tokens.append(("punct", raw))
            else:
                tokens.append(("word", raw.lower()))

    relations: set[str] = set()
    scopes: list[dict[str, bool]] = [
        {"in_from_list": False, "expecting": False, "is_func_args": False}
    ]
    i = 0
    while i < len(tokens):
        tkind, val = tokens[i]
        scope = scopes[-1]
        if tkind == "punct":
            if val == "(":
                prev = tokens[i - 1] if i > 0 else None
                is_func_args = bool(
                    prev is not None and prev[0] == "word" and prev[1] not in _SQL_SUBQUERY_LEADERS
                )
                scope["expecting"] = False
                scopes.append(
                    {"in_from_list": False, "expecting": False, "is_func_args": is_func_args}
                )
            elif val == ")":
                if len(scopes) > 1:
                    scopes.pop()
                else:
                    scope["in_from_list"] = False
                    scope["expecting"] = False
                    scope["is_func_args"] = False
            elif val == ",":
                if scope["in_from_list"]:
                    scope["expecting"] = True
            elif val == ";":
                scope["in_from_list"] = False
                scope["expecting"] = False
            i += 1
            continue

        prev_punct = tokens[i - 1][1] if i > 0 and tokens[i - 1][0] == "punct" else None
        if tkind == "word" and prev_punct != ".":
            if val == "select":
                scope["is_func_args"] = False
            if val == "from":
                if scope["is_func_args"]:
                    i += 1
                    continue
                scope["expecting"] = True
                scope["in_from_list"] = True
                i += 1
                continue
            if val == "join":
                scope["expecting"] = True
                scope["in_from_list"] = False
                i += 1
                continue
            if scope["expecting"] and val in ("lateral", "only"):
                i += 1
                continue
            if scope["in_from_list"] and val in _SQL_FROM_TERMINATORS:
                scope["in_from_list"] = False
                scope["expecting"] = False
                i += 1
                continue

        if scope["expecting"]:
            rel = val
            if (
                i + 2 < len(tokens)
                and tokens[i + 1] == ("punct", ".")
                and tokens[i + 2][0] != "punct"
            ):
                rel = tokens[i + 2][1]
                i += 2
            nxt = tokens[i + 1] if i + 1 < len(tokens) else None
            if nxt != ("punct", "("):
                relations.add(rel)
            scope["expecting"] = False
        i += 1
    return relations


def _validate_readonly_sql(sql: str) -> str:
    """Ensure SQL is a single read-only SELECT / WITH statement."""
    # Replace comments/literals with whitespace so token boundaries like
    # `SELECT/*comment*/1` are preserved during validation.
    code_only = "".join(
        text if kind == "code" else " " for kind, text in _lex_sql_spans(sql)
    ).strip()
    if not code_only:
        raise ValueError("SQL derivation query must not be empty.")
    stripped = code_only.rstrip(";").strip()
    if ";" in stripped:
        raise ValueError("SQL derivation must contain a single SELECT statement.")
    if _SQL_FORBIDDEN_LEADING_RE.match(stripped):
        raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")
    if not re.match(r"^(?:select|with)\b", stripped, re.IGNORECASE):
        raise ValueError("SQL derivation must begin with SELECT or WITH.")
    return sql.strip().rstrip(";")


def _prepare_layer_table(
    features: list[dict[str, Any]],
) -> tuple[list[str], list[tuple[Any, ...]], str]:
    """Convert GeoJSON features into tabular columns, row tuples, and geometry column name."""
    prop_cols: list[str] = []
    seen_lower: set[str] = set()
    for feat in features:
        props = feat.get("properties")
        if not isinstance(props, dict):
            continue
        for key in props:
            lowered = str(key).lower()
            if lowered not in seen_lower:
                seen_lower.add(lowered)
                prop_cols.append(str(key))
    geom_col = "geom" if "geom" not in seen_lower else "__geolibre_geom"
    cols = [*prop_cols, geom_col]
    rows: list[tuple[Any, ...]] = []
    for feat in features:
        props = feat.get("properties") if isinstance(feat.get("properties"), dict) else {}
        geom = feat.get("geometry")
        geom_json = json.dumps(geom) if isinstance(geom, dict) else None
        row_vals: list[Any] = []
        for col in prop_cols:
            val = props.get(col)
            if isinstance(val, (dict, list)):
                val = json.dumps(val)
            row_vals.append(val)
        row_vals.append(geom_json)
        rows.append(tuple(row_vals))
    return cols, rows, geom_col


def _sqlite_col_type(values: list[Any]) -> str:
    non_null = [v for v in values if v is not None]
    if not non_null:
        return "TEXT"
    if all(isinstance(v, bool) for v in non_null):
        return "INTEGER"
    if all(isinstance(v, int) and not isinstance(v, bool) for v in non_null):
        return "INTEGER"
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null):
        return "REAL"
    return "TEXT"


def _duckdb_col_type(values: list[Any]) -> str:
    non_null = [v for v in values if v is not None]
    if not non_null:
        return "VARCHAR"
    if all(isinstance(v, bool) for v in non_null):
        return "BOOLEAN"
    if all(isinstance(v, int) and not isinstance(v, bool) for v in non_null):
        return "BIGINT"
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null):
        return "DOUBLE"
    return "VARCHAR"


def _normalize_sql_scalar(value: Any) -> Any:
    if isinstance(value, decimal.Decimal):
        return float(value)
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value


def _rows_to_features(
    columns: list[str],
    rows: list[tuple[Any, ...]],
    *,
    geom_cols: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Reconstruct GeoJSON features from SQL query result rows.

    When ``geom_cols`` is provided (the exact geometry column names registered
    on the queried tables), matches only those names (preferring
    ``__geolibre_geom`` when present) so user attribute properties named
    ``geometry`` or ``geom`` are preserved intact.
    """
    candidates = (
        {c.lower() for c in geom_cols}
        if geom_cols is not None
        else {"__geolibre_geom", "geom", "geometry"}
    )
    geom_idx: int | None = None
    if "__geolibre_geom" in candidates:
        for idx, col in enumerate(columns):
            if col.lower() == "__geolibre_geom":
                geom_idx = idx
                break
    if geom_idx is None:
        # Match right-to-left so a registered geometry column emitted after properties wins.
        for idx in range(len(columns) - 1, -1, -1):
            if columns[idx].lower() in candidates:
                geom_idx = idx
                break
    features: list[dict[str, Any]] = []
    for row in rows:
        geom: dict[str, Any] | None = None
        props: dict[str, Any] = {}
        for idx, col in enumerate(columns):
            raw = row[idx]
            if idx == geom_idx:
                if isinstance(raw, dict) and isinstance(raw.get("type"), str):
                    geom = raw
                elif isinstance(raw, str) and raw.strip():
                    try:
                        parsed = json.loads(raw)
                        if isinstance(parsed, dict) and isinstance(parsed.get("type"), str):
                            geom = parsed
                    except json.JSONDecodeError:
                        geom = None
                continue
            props[col] = _normalize_sql_scalar(raw)
        features.append({"type": "Feature", "geometry": geom, "properties": props})
    return features


def _execute_sql_with_duckdb(
    sql: str, tables: list[tuple[str, list[dict[str, Any]]]]
) -> list[dict[str, Any]]:
    import duckdb  # type: ignore[import-untyped]

    conn = duckdb.connect(":memory:")
    try:
        conn.execute("SET enable_external_access = false")
        geom_cols: set[str] = set()
        for table_name, features in tables:
            cols, rows, geom_col = _prepare_layer_table(features)
            geom_cols.add(geom_col)
            col_defs = []
            for idx, col in enumerate(cols):
                col_type = _duckdb_col_type([r[idx] for r in rows])
                col_defs.append(f"{_sql_quote_ident(col)} {col_type}")
            conn.execute(f"CREATE TABLE {_sql_quote_ident(table_name)} ({', '.join(col_defs)})")
            if rows:
                placeholders = ", ".join(["?"] * len(cols))
                conn.executemany(
                    f"INSERT INTO {_sql_quote_ident(table_name)} VALUES ({placeholders})",
                    rows,
                )
        cursor = conn.execute(sql)
        columns = [desc[0] for desc in (cursor.description or ())]
        result_rows = cursor.fetchall()
        return _rows_to_features(columns, result_rows, geom_cols=geom_cols)
    finally:
        conn.close()


def _execute_sql_with_sqlite(
    sql: str, tables: list[tuple[str, list[dict[str, Any]]]]
) -> list[dict[str, Any]]:
    conn = sqlite3.connect(":memory:")
    try:
        geom_cols: set[str] = set()
        for table_name, features in tables:
            cols, rows, geom_col = _prepare_layer_table(features)
            geom_cols.add(geom_col)
            col_defs = []
            for idx, col in enumerate(cols):
                col_type = _sqlite_col_type([r[idx] for r in rows])
                col_defs.append(f"{_sql_quote_ident(col)} {col_type}")
            conn.execute(f"CREATE TABLE {_sql_quote_ident(table_name)} ({', '.join(col_defs)})")
            if rows:
                placeholders = ", ".join(["?"] * len(cols))
                conn.executemany(
                    f"INSERT INTO {_sql_quote_ident(table_name)} VALUES ({placeholders})",
                    rows,
                )
        cursor = conn.execute(sql)
        columns = [desc[0] for desc in (cursor.description or ())]
        result_rows = cursor.fetchall()
        return _rows_to_features(columns, result_rows, geom_cols=geom_cols)
    finally:
        conn.close()


def _execute_sql_query_derivation(
    layer_id: str,
    derivation: dict[str, Any],
    *,
    all_layers: list[dict[str, Any]],
    effective_params: dict[str, Any],
    app_params_by_id: dict[str, dict[str, Any]],
    prefer_duckdb: bool = True,
    planned_tables: list[tuple[dict[str, Any], str]] | None = None,
) -> tuple[int, list[dict[str, Any]]]:
    raw_sql = derivation.get("sql")
    if not isinstance(raw_sql, str) or not raw_sql.strip():
        raise ValueError(f"SQL derivation on layer '{layer_id}' is missing a non-empty 'sql'.")
    engine = derivation.get("engine", "duckdb")
    if engine != "duckdb":
        raise ValueError(
            f"SQL derivation on layer '{layer_id}' has unsupported engine '{engine}'; "
            "expected 'duckdb'."
        )
    interpolated = interpolate_sql_parameters(raw_sql, effective_params, app_params_by_id)
    validated_sql = _validate_readonly_sql(interpolated)
    referenced_rels = _extract_sql_relation_names(validated_sql)
    assigned = (
        planned_tables
        if planned_tables is not None
        else assign_sql_table_names(all_layers, exclude_layer_id=layer_id)
    )
    tables: list[tuple[str, list[dict[str, Any]]]] = []
    input_count = 0
    for src_layer, table_name in assigned:
        if table_name.lower() not in referenced_rels:
            continue
        feats = (src_layer.get("geojson") or {}).get("features") or []
        tables.append((table_name, feats))
        input_count += len(feats)

    use_duckdb = prefer_duckdb
    if use_duckdb:
        try:
            import duckdb  # type: ignore[import-untyped]  # noqa: F401
        except ImportError:
            use_duckdb = False
            warnings.warn(
                f"duckdb is not installed; executing sql-query derivation on layer '{layer_id}' "
                "using sqlite3 fallback (install duckdb for full DuckDB SQL compatibility).",
                UserWarning,
                stacklevel=2,
            )

    if use_duckdb:
        out_features = _execute_sql_with_duckdb(validated_sql, tables)
    else:
        try:
            out_features = _execute_sql_with_sqlite(validated_sql, tables)
        except sqlite3.Error as exc:
            raise ValueError(
                f"SQL derivation on layer '{layer_id}' failed under sqlite3 fallback: {exc}. "
                "Install duckdb (`pip install duckdb`) for full DuckDB SQL syntax."
            ) from exc
    return input_count, out_features


def _point_in_ring(x: float, y: float, ring: list[Any]) -> bool:
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = float(ring[i][0]), float(ring[i][1])
        xj, yj = float(ring[j][0]), float(ring[j][1])
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def _point_in_polygon_geom(x: float, y: float, geom: dict[str, Any]) -> bool:
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Polygon" and isinstance(coords, list) and coords:
        if not _point_in_ring(x, y, coords[0]):
            return False
        return not any(_point_in_ring(x, y, hole) for hole in coords[1:])
    if gtype == "MultiPolygon" and isinstance(coords, list):
        return any(
            _point_in_polygon_geom(x, y, {"type": "Polygon", "coordinates": poly})
            for poly in coords
        )
    return False


def _clip_features(
    features: list[dict[str, Any]], overlay_features: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    if not overlay_features:
        return []
    try:
        from shapely.geometry import mapping, shape  # type: ignore[import-untyped]
        from shapely.ops import unary_union  # type: ignore[import-untyped]

        clip_shapes = [
            shape(feat["geometry"])
            for feat in overlay_features
            if isinstance(feat.get("geometry"), dict)
        ]
        if not clip_shapes:
            return []
        mask = unary_union(clip_shapes)
        out: list[dict[str, Any]] = []
        for feat in features:
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            clipped = shape(geom).intersection(mask)
            if clipped.is_empty:
                continue
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": mapping(clipped),
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out
    except ImportError:
        overlay_geoms = [
            feat["geometry"] for feat in overlay_features if isinstance(feat.get("geometry"), dict)
        ]
        out = []
        for feat in features:
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            gtype = geom.get("type")
            if gtype == "Point":
                coords = geom.get("coordinates")
                if (
                    isinstance(coords, list)
                    and len(coords) >= 2
                    and any(
                        _point_in_polygon_geom(float(coords[0]), float(coords[1]), og)
                        for og in overlay_geoms
                    )
                ):
                    out.append(copy.deepcopy(feat))
            else:
                raise RuntimeError(
                    f"Clipping '{gtype}' geometries requires shapely: "
                    "pip install 'geolibre[vector]'"
                )
        return out


def _resolve_vector_tool_params(
    lid: str,
    derivation: dict[str, Any],
    *,
    effective_params: dict[str, Any],
    app_params_by_id: dict[str, dict[str, Any]],
    resolve_param_refs: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]]]:
    """Resolve ``$param:`` refs and ``parameterBindings`` once for planning and execution."""
    raw_params = (
        derivation.get("parameters") if isinstance(derivation.get("parameters"), dict) else {}
    )
    resolved_params = resolve_param_refs(raw_params, effective_params)
    synthetic_overlay_features: dict[str, list[dict[str, Any]]] = {}
    bindings = derivation.get("parameterBindings")
    if isinstance(bindings, dict):
        for param_key, app_param_id in bindings.items():
            if not isinstance(app_param_id, str) or not app_param_id.strip():
                continue
            param_def = app_params_by_id.get(app_param_id)
            if app_param_id not in effective_params and param_def is None:
                raise ValueError(
                    f"Derived layer '{lid}' binds '{param_key}' to unknown parameter "
                    f"'{app_param_id}'."
                )
            bound_val = effective_params.get(
                app_param_id, param_def.get("value") if param_def else None
            )
            if isinstance(param_def, dict) and param_def.get("type") == "aoi":
                if isinstance(bound_val, dict):
                    syn_id = f"__geolibre_param_aoi_{app_param_id}"
                    synthetic_overlay_features[syn_id] = [
                        {
                            "type": "Feature",
                            "properties": {"parameterId": app_param_id},
                            "geometry": copy.deepcopy(bound_val),
                        }
                    ]
                    resolved_params[param_key] = syn_id
                else:
                    resolved_params.pop(param_key, None)
            else:
                resolved_params[param_key] = copy.deepcopy(bound_val)
    return resolved_params, synthetic_overlay_features


def _collect_graph_input_refs(
    graph: dict[str, Any],
    *,
    effective_params: dict[str, Any],
    cli_overrides: dict[str, Any],
    node_inputs: dict[str, Any],
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    resolve_layer_ref: Callable[
        [str, dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], str],
        dict[str, Any] | None,
    ],
    resolve_param_value: Callable[[Any, dict[str, Any]], Any],
    layer_id: str,
) -> list[str]:
    """Collect effective upstream layer IDs referenced by a model graph.

    Accounts for ``--input`` overrides, legacy ``--param <nodeId>=...`` layer
    overrides, and ``$param:`` bindings, ignoring inline GeoJSON dicts and file
    paths.
    """
    layer_ids: list[str] = []

    def _maybe_record_ref(ref: Any, *, must_exist: bool) -> None:
        if not isinstance(ref, str) or not ref.strip():
            return
        cleaned = ref.strip()
        target = resolve_layer_ref(
            cleaned, layers_by_id, layers_by_name, f"Derived layer '{layer_id}'"
        )
        if target is not None:
            layer_ids.append(str(target["id"]))
        elif must_exist:
            raise ValueError(
                f"Derived layer '{layer_id}' depends on unknown upstream layer '{cleaned}'."
            )

    def _walk(nodes: Any, depth: int = 0) -> None:
        if depth > 32 or not isinstance(nodes, list):
            return
        for node in nodes:
            if not isinstance(node, dict):
                continue
            nid = str(node.get("id") or "")
            kind = str(node.get("kind") or "").strip().lower()
            if kind == "input":
                if nid and nid in node_inputs:
                    override_val = node_inputs[nid]
                    if isinstance(override_val, str):
                        _maybe_record_ref(override_val, must_exist=False)
                elif nid and nid in cli_overrides:
                    override_val = cli_overrides[nid]
                    if isinstance(override_val, str):
                        _maybe_record_ref(override_val, must_exist=False)
                else:
                    raw_params = (
                        node.get("parameters") if isinstance(node.get("parameters"), dict) else {}
                    )
                    if "layerId" in node:
                        raw_ref = node.get("layerId")
                    elif "layer_id" in node:
                        raw_ref = node.get("layer_id")
                    else:
                        raw_ref = raw_params.get("layer")
                    if raw_ref is not None:
                        resolved = resolve_param_value(raw_ref, effective_params)
                        if isinstance(resolved, str):
                            _maybe_record_ref(resolved, must_exist=True)
            elif kind == "tool":
                raw_params = (
                    node.get("parameters") if isinstance(node.get("parameters"), dict) else {}
                )
                raw_ref = raw_params.get("layer")
                if raw_ref is not None:
                    resolved = resolve_param_value(raw_ref, effective_params)
                    if isinstance(resolved, str):
                        _maybe_record_ref(resolved, must_exist=True)
            body = node.get("body")
            if isinstance(body, dict):
                _walk(body.get("nodes"), depth + 1)

    _walk(graph.get("nodes"))
    return list(dict.fromkeys(layer_ids))


def _resolve_derivation_model(
    layer_id: str,
    derivation: dict[str, Any],
    models_by_id: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any] | None, dict[str, Any]]:
    inline_graph = derivation.get("graph")
    if isinstance(inline_graph, dict) and inline_graph.get("nodes"):
        return None, inline_graph
    model_id = derivation.get("modelId")
    if not isinstance(model_id, str) or not model_id.strip():
        raise ValueError(
            f"Model-graph derivation on layer '{layer_id}' is missing 'modelId' or inline 'graph'."
        )
    model = models_by_id.get(model_id)
    if model is None:
        raise ValueError(f"Derived layer '{layer_id}' references unknown model '{model_id}'.")
    graph = model.get("graph")
    if not isinstance(graph, dict) or not graph.get("nodes"):
        raise ValueError(f"Model '{model_id}' referenced by layer '{layer_id}' has no valid graph.")
    return model, graph


def _apply_model_graph_bindings(
    graph: dict[str, Any],
    bindings: dict[str, Any],
    effective_params: dict[str, Any],
    layer_id: str,
) -> dict[str, Any]:
    """Inject ``parameterBindings`` (``nodeId.paramKey -> appParamId``) into a graph copy."""
    graph_params = dict(effective_params)
    nodes_by_id: dict[str, dict[str, Any]] = {}

    def _index_nodes(nodes: Any) -> None:
        if not isinstance(nodes, list):
            return
        for node in nodes:
            if isinstance(node, dict) and isinstance(node.get("id"), str):
                nodes_by_id[node["id"]] = node
                body = node.get("body")
                if isinstance(body, dict):
                    _index_nodes(body.get("nodes"))

    _index_nodes(graph.get("nodes"))

    for binding_key, app_param_id in bindings.items():
        if not isinstance(app_param_id, str) or not app_param_id.strip():
            continue
        if app_param_id not in effective_params:
            raise ValueError(
                f"Derived layer '{layer_id}' binds '{binding_key}' to unknown parameter "
                f"'{app_param_id}'."
            )
        bound_val = copy.deepcopy(effective_params[app_param_id])
        if "." in binding_key:
            node_id, param_key = binding_key.split(".", 1)
            target_node = nodes_by_id.get(node_id)
            if target_node is None:
                raise ValueError(
                    f"Derived layer '{layer_id}' binds '{binding_key}' to unknown graph node "
                    f"'{node_id}'."
                )
            params = target_node.get("parameters")
            if not isinstance(params, dict):
                params = {}
                target_node["parameters"] = params
            params[param_key] = bound_val
        else:
            graph_params[binding_key] = bound_val
    return graph_params


def collect_derived_model_ids(layers: list[dict[str, Any]]) -> set[str]:
    """Return model IDs claimed by active ``model-graph`` layer derivations."""
    ids: set[str] = set()
    for layer in layers:
        if not isinstance(layer, dict):
            continue
        derivation = layer.get("derivation")
        if (
            isinstance(derivation, dict)
            and derivation.get("autoUpdate") is not False
            and derivation.get("kind") == "model-graph"
            and isinstance(derivation.get("modelId"), str)
            and derivation["modelId"].strip()
        ):
            ids.add(derivation["modelId"].strip())
    return ids


def execute_reactive_derivations(
    payload: dict[str, Any],
    *,
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    effective_params: dict[str, Any],
    project_defaults: dict[str, Any],
    app_params_by_id: dict[str, dict[str, Any]],
    cli_overrides: dict[str, Any],
    node_inputs: dict[str, Any],
    consumed_inputs: set[str],
    declared_param_names: set[str],
    base_dir: Path,
    resolve_layer_ref: Callable[
        [str, dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], str],
        dict[str, Any] | None,
    ],
    resolve_param_refs: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]],
    resolve_param_value: Callable[[Any, dict[str, Any]], Any],
    collect_param_defaults: Callable[[Any, dict[str, Any]], None],
    execute_step: Callable[..., list[dict[str, Any]]],
    execute_model_graph: Callable[..., tuple[list[Any], list[tuple[str, list[dict[str, Any]]]]]],
    step_summary_cls: type[Any],
    prefer_duckdb: bool = True,
) -> tuple[list[Any], list[dict[str, Any]], list[dict[str, Any]] | None]:
    """Execute all active ``layer.derivation`` specs in topological order.

    Returns:
        ``(step_summaries, derivation_records, last_output_features)``
    """
    layers = [layer for layer in (payload.get("layers") or []) if isinstance(layer, dict)]
    derived_layers: list[dict[str, Any]] = []
    derived_by_id: dict[str, dict[str, Any]] = {}
    for layer in layers:
        derivation = layer.get("derivation")
        if not isinstance(derivation, dict) or derivation.get("autoUpdate") is False:
            continue
        lid = str(layer.get("id") or "")
        if not lid:
            raise ValueError("Derived layer is missing a valid 'id'.")
        derived_layers.append(layer)
        derived_by_id[lid] = layer

    if not derived_layers:
        return [], [], None

    models_by_id: dict[str, dict[str, Any]] = {}
    for models_key in ("processingModels", "models"):
        raw_models = payload.get(models_key)
        if isinstance(raw_models, list):
            for model in raw_models:
                if isinstance(model, dict) and isinstance(model.get("id"), str):
                    models_by_id[model["id"]] = model

    # 1. Extract upstream layer dependencies (using resolved parameters and
    # stable SQL table aliases) for every active derived layer.
    upstream_by_layer: dict[str, list[str]] = {}
    planned_vector_params: dict[str, tuple[dict[str, Any], dict[str, list[dict[str, Any]]]]] = {}
    planned_sql_tables: dict[str, list[tuple[dict[str, Any], str]]] = {}
    planned_model_graphs: dict[
        str, tuple[dict[str, Any] | None, dict[str, Any], dict[str, Any]]
    ] = {}

    for layer in derived_layers:
        lid = str(layer["id"])
        derivation = layer["derivation"]
        kind = str(derivation.get("kind") or "").strip()
        upstream_ids: list[str] = []

        if kind == "vector-tool":
            resolved_params, synthetic_overlays = _resolve_vector_tool_params(
                lid,
                derivation,
                effective_params=effective_params,
                app_params_by_id=app_params_by_id,
                resolve_param_refs=resolve_param_refs,
            )
            planned_vector_params[lid] = (resolved_params, synthetic_overlays)
            for param_key, val in resolved_params.items():
                if param_key not in _VECTOR_TOOL_LAYER_PARAM_KEYS:
                    continue
                refs = val if isinstance(val, list) else [val]
                for ref in refs:
                    if not isinstance(ref, str) or not ref.strip():
                        continue
                    if ref in synthetic_overlays:
                        continue
                    target = resolve_layer_ref(
                        ref.strip(), layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is None:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{ref}'."
                        )
                    upstream_ids.append(str(target["id"]))
            for uid in derivation.get("upstreamLayerIds") or ():
                if isinstance(uid, str) and uid.strip():
                    target = resolve_layer_ref(
                        uid.strip(), layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is None:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{uid}'."
                        )
                    upstream_ids.append(str(target["id"]))

        elif kind == "sql-query":
            for uid in derivation.get("upstreamLayerIds") or ():
                if isinstance(uid, str) and uid.strip():
                    target = resolve_layer_ref(
                        uid.strip(), layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is None:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{uid}'."
                        )
                    upstream_ids.append(str(target["id"]))
            assigned_for_query = assign_sql_table_names(layers, exclude_layer_id=lid)
            planned_sql_tables[lid] = assigned_for_query
            raw_sql = derivation.get("sql")
            if isinstance(raw_sql, str) and raw_sql.strip():
                referenced_rels = _extract_sql_relation_names(raw_sql)
                for src_layer, table_name in assigned_for_query:
                    if table_name.lower() in referenced_rels:
                        upstream_ids.append(str(src_layer["id"]))

        elif kind == "model-graph":
            model_rec, raw_graph = _resolve_derivation_model(lid, derivation, models_by_id)
            model_defaults: dict[str, Any] = {}
            if isinstance(model_rec, dict):
                collect_param_defaults(model_rec.get("parameters"), model_defaults)
            # Precedence: project defaults < model defaults < CLI overrides
            base_model_params = {**project_defaults, **model_defaults, **cli_overrides}
            graph_copy = copy.deepcopy(raw_graph)
            bindings = derivation.get("parameterBindings")
            graph_params = (
                _apply_model_graph_bindings(graph_copy, bindings, base_model_params, lid)
                if isinstance(bindings, dict)
                else dict(base_model_params)
            )
            planned_model_graphs[lid] = (model_rec, graph_copy, graph_params)
            upstream_ids.extend(
                _collect_graph_input_refs(
                    graph_copy,
                    effective_params=graph_params,
                    cli_overrides=cli_overrides,
                    node_inputs=node_inputs,
                    layers_by_id=layers_by_id,
                    layers_by_name=layers_by_name,
                    resolve_layer_ref=resolve_layer_ref,
                    resolve_param_value=resolve_param_value,
                    layer_id=lid,
                )
            )
        else:
            raise ValueError(f"Derived layer '{lid}' has unsupported derivation kind: '{kind}'.")

        deduped = list(dict.fromkeys(upstream_ids))
        if lid in deduped:
            raise ValueError(f"Cyclic reactive layer dependency detected involving layer '{lid}'.")
        upstream_by_layer[lid] = deduped

    # 2. Kahn topological sort over active derived layers.
    derived_order = [str(layer["id"]) for layer in derived_layers]
    indegree: dict[str, int] = {lid: 0 for lid in derived_order}
    dependents: dict[str, list[str]] = {lid: [] for lid in derived_order}
    for lid in derived_order:
        for uid in upstream_by_layer[lid]:
            if uid in derived_by_id:
                dependents[uid].append(lid)
                indegree[lid] += 1

    queue: deque[str] = deque(lid for lid in derived_order if indegree[lid] == 0)
    topo_order: list[str] = []
    while queue:
        lid = queue.popleft()
        topo_order.append(lid)
        for child in dependents[lid]:
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)

    if len(topo_order) != len(derived_order):
        cycle_nodes = [lid for lid in derived_order if indegree[lid] > 0]
        raise ValueError(
            "Cyclic reactive layer dependency detected involving layer(s): "
            + ", ".join(cycle_nodes)
        )

    # 3. Execute each derived layer in topological order, updating layer["geojson"] in place.
    step_summaries: list[Any] = []
    derivation_records: list[dict[str, Any]] = []
    last_features: list[dict[str, Any]] | None = None

    for lid in topo_order:
        layer = derived_by_id[lid]
        derivation = layer["derivation"]
        kind = str(derivation["kind"]).strip()
        upstream_ids = upstream_by_layer[lid]

        if kind == "vector-tool":
            tool_id = str(derivation.get("toolId") or "").strip()
            if not tool_id:
                raise ValueError(f"Vector-tool derivation on layer '{lid}' is missing 'toolId'.")
            resolved_params, synthetic_overlay_features = planned_vector_params[lid]

            in_features: list[dict[str, Any]] = []
            if isinstance(resolved_params.get("layer"), str):
                src = resolve_layer_ref(
                    resolved_params["layer"], layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                )
                if src is None:
                    raise ValueError(
                        f"Derived layer '{lid}' references unknown layer "
                        f"'{resolved_params['layer']}'."
                    )
                in_features = copy.deepcopy((src.get("geojson") or {}).get("features") or [])
            elif isinstance(resolved_params.get("layers"), list):
                for ref in resolved_params["layers"]:
                    if isinstance(ref, str):
                        src = resolve_layer_ref(
                            ref, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                        )
                        if src is None:
                            raise ValueError(
                                f"Derived layer '{lid}' references unknown layer '{ref}'."
                            )
                        in_features.extend(
                            copy.deepcopy((src.get("geojson") or {}).get("features") or [])
                        )
            elif upstream_ids:
                src = layers_by_id[upstream_ids[0]]
                in_features = copy.deepcopy((src.get("geojson") or {}).get("features") or [])

            norm_tool = tool_id.lower().replace("-", "_")
            if norm_tool == "clip":
                overlay_ref = resolved_params.get("overlay")
                if overlay_ref is None:
                    out_features = copy.deepcopy(in_features)
                elif isinstance(overlay_ref, str) and overlay_ref in synthetic_overlay_features:
                    out_features = _clip_features(
                        in_features, synthetic_overlay_features[overlay_ref]
                    )
                elif isinstance(overlay_ref, str):
                    ov_layer = resolve_layer_ref(
                        overlay_ref, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if ov_layer is None:
                        raise ValueError(
                            f"Derived layer '{lid}' references unknown overlay layer "
                            f"'{overlay_ref}'."
                        )
                    ov_feats = (ov_layer.get("geojson") or {}).get("features") or []
                    out_features = _clip_features(in_features, ov_feats)
                else:
                    raise ValueError(
                        f"Derived layer '{lid}' clip 'overlay' must be a layer id or AOI binding."
                    )
            else:
                out_features = execute_step(tool_id, in_features, resolved_params, allow_merge=True)

            in_count = len(in_features)
            summary_tool = f"derivation:{tool_id}"

        elif kind == "sql-query":
            in_count, out_features = _execute_sql_query_derivation(
                lid,
                derivation,
                all_layers=layers,
                effective_params=effective_params,
                app_params_by_id=app_params_by_id,
                prefer_duckdb=prefer_duckdb,
                planned_tables=planned_sql_tables[lid],
            )
            summary_tool = "derivation:sql-query"

        else:  # model-graph
            _model_rec, graph, graph_params = planned_model_graphs[lid]
            outputs_by_node_id: dict[str, list[dict[str, Any]]] = {}
            g_summaries, g_outputs = execute_model_graph(
                graph,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                effective_params=graph_params,
                cli_overrides=cli_overrides,
                node_inputs=node_inputs,
                consumed_inputs=consumed_inputs,
                declared_param_names=declared_param_names | set(graph_params),
                is_project=True,
                default_features=[],
                base_dir=base_dir,
                outputs_by_node_id=outputs_by_node_id,
            )
            # Register named graph outputs in memory so downstream ordinary models
            # referencing a claimed model's output name continue to resolve it.
            for out_idx, (out_name, out_feats) in enumerate(g_outputs):
                if out_name not in layers_by_name:
                    layers_by_name.setdefault(out_name, []).append(
                        {
                            "id": f"derivation-graph-output:{lid}:{out_idx}:{out_name}",
                            "name": out_name,
                            "type": "geojson",
                            "geojson": {
                                "type": "FeatureCollection",
                                "features": copy.deepcopy(out_feats),
                            },
                        }
                    )
            output_node_id = derivation.get("outputNodeId")
            selected_features: list[dict[str, Any]] | None = None
            if isinstance(output_node_id, str) and output_node_id.strip():
                wanted = output_node_id.strip()
                # Select by exact output node ID first, falling back to output name.
                if wanted in outputs_by_node_id:
                    selected_features = outputs_by_node_id[wanted]
                else:
                    for out_name, out_feats in g_outputs:
                        if out_name == wanted:
                            selected_features = out_feats
                            break
                if selected_features is None:
                    raise ValueError(
                        f"Model-graph derivation on layer '{lid}' could not find output '{wanted}'."
                    )
            elif g_outputs:
                selected_features = g_outputs[-1][1]
            else:
                selected_features = []

            out_features = selected_features
            in_count = g_summaries[0].input_count if g_summaries else 0
            summary_tool = f"derivation:model-graph:{derivation.get('modelId') or 'inline'}"

        layer["geojson"] = {"type": "FeatureCollection", "features": out_features}
        last_features = out_features
        step_summaries.append(
            step_summary_cls(
                step_id=f"derivation:{lid}",
                tool_id=summary_tool,
                input_count=in_count,
                output_count=len(out_features),
            )
        )
        derivation_records.append(
            {
                "layer_id": lid,
                "kind": kind,
                "upstream_layer_ids": upstream_ids,
                "input_count": in_count,
                "output_count": len(out_features),
            }
        )

    return step_summaries, derivation_records, last_features
