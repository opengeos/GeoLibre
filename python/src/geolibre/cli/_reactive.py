"""Reactive layer derivation DAG execution for ``geolibre run``."""

from __future__ import annotations

import copy
import datetime
import decimal
import heapq
import json
import math
import os
import re
import sqlite3
import threading
import time
import warnings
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


_DOLLAR_QUOTE_TAG_RE = re.compile(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$")


def _lex_sql_spans(sql: str) -> list[tuple[str, str]]:
    """Split SQL into ``(kind, text)`` spans.

    Span kinds: ``code``, ``single``, ``double``, ``dollar``, ``comment``.
    """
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
        if ch == "$" and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in ("_", "$"))):
            tag_match = _DOLLAR_QUOTE_TAG_RE.match(sql, i)
            if tag_match is not None:
                tag = tag_match.group(0)
                flush_code(i)
                close_idx = sql.find(tag, i + len(tag))
                if close_idx == -1:
                    raise ValueError(
                        f"Unterminated dollar-quoted string ({tag}) in SQL derivation."
                    )
                end = close_idx + len(tag)
                spans.append(("dollar", sql[i:end]))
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

        if (
            subfield is not None
            and param_type != "date-range"
            and not (isinstance(value, (list, tuple)) and len(value) == 2)
        ):
            raise ValueError(
                f"Parameter '{pid}' is not a [start, end] pair; '.{subfield}' does not apply."
            )
        if param_type == "aoi":
            if value is None:
                return "NULL"
            return _sql_quote_literal(json.dumps(value))
        if param_type == "date-range" or (
            isinstance(value, (list, tuple)) and len(value) == 2 and subfield in ("start", "end")
        ):
            if not isinstance(value, (list, tuple)) or len(value) != 2:
                raise ValueError(f"Date-range parameter '{pid}' must be a [start, end] pair.")
            if subfield is None:
                raise ValueError(
                    f"Date-range parameter '{pid}' must be referenced as "
                    f"'{{{{{pid}.start}}}}' or '{{{{{pid}.end}}}}'."
                )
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
    }
)

_SQL_JOIN_MODIFIERS = frozenset(
    {
        "inner",
        "left",
        "right",
        "full",
        "outer",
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

_SQL_ALIAS_STOP_WORDS = (
    _SQL_FROM_TERMINATORS
    | _SQL_JOIN_MODIFIERS
    | frozenset({"join", "on", "using", "as", "lateral", "only", "with"})
)


def _tokenize_sql(sql: str) -> list[tuple[str, str]]:
    """Tokenize SQL into ``("word" | "quoted" | "punct", lowercased_text)`` tokens."""
    tokens: list[tuple[str, str]] = []
    for kind, text in _lex_sql_spans(sql):
        if kind == "double":
            unquoted = text[1:-1].replace('""', '"').lower()
            if unquoted:
                tokens.append(("quoted", unquoted))
            continue
        if kind != "code":
            continue
        for match in re.finditer(r"[a-zA-Z_][a-zA-Z0-9_$]*|[(),.;*]", text):
            raw = match.group(0)
            if len(raw) == 1 and raw in "(),.;*":
                tokens.append(("punct", raw))
            else:
                tokens.append(("word", raw.lower()))
    return tokens


def _extract_sql_relation_names(sql: str) -> set[str]:
    """Extract lowercased table names appearing in FROM, JOIN, and comma-FROM lists.

    Handles comma-separated FROM lists (including after explicit JOINs),
    parenthesized table expressions (``FROM (a JOIN b ON ...)``), CTE scope
    shadowing (``WITH b AS (...) SELECT * FROM b``), schema qualification,
    subqueries, and ignores ``FROM`` inside function calls such as
    ``EXTRACT(YEAR FROM col)``.
    """
    tokens = _tokenize_sql(sql)
    relations: set[str] = set()

    def _new_scope(
        *,
        in_from_list: bool = False,
        expecting: bool = False,
        is_func_args: bool = False,
        ctes: set[str] | None = None,
        is_cte_body: bool = False,
        is_cte_cols: bool = False,
    ) -> dict[str, Any]:
        return {
            "in_from_list": in_from_list,
            "expecting": expecting,
            "is_func_args": is_func_args,
            "ctes": set(ctes) if ctes else set(),
            "with_state": None,
            "with_recursive": False,
            "pending_cte_name": None,
            "is_cte_body": is_cte_body,
            "is_cte_cols": is_cte_cols,
        }

    scopes: list[dict[str, Any]] = [_new_scope()]
    i = 0
    while i < len(tokens):
        tkind, val = tokens[i]
        scope = scopes[-1]

        # Handle CTE header states (`WITH [RECURSIVE] cte [(cols)] AS [NOT MATERIALIZED] (...)`)
        with_state = scope["with_state"]
        if with_state == "name":
            if tkind == "word" and val == "recursive":
                scope["with_recursive"] = True
                i += 1
                continue
            if tkind in ("word", "quoted"):
                scope["pending_cte_name"] = val
                scope["with_state"] = "after_name"
                i += 1
                continue
            scope["with_state"] = None
        elif with_state == "after_name":
            if tkind == "punct" and val == "(":
                scopes.append(_new_scope(ctes=scope["ctes"], is_cte_cols=True))
                i += 1
                continue
            if tkind == "word" and val == "as":
                scope["with_state"] = "expect_body"
                i += 1
                continue
            scope["with_state"] = None
            scope["pending_cte_name"] = None
        elif with_state == "expect_body":
            if tkind == "word" and val in ("not", "materialized"):
                i += 1
                continue
            if tkind == "punct" and val == "(":
                body_ctes = set(scope["ctes"])
                pending_name = scope["pending_cte_name"]
                if scope["with_recursive"] and pending_name:
                    scope["ctes"].add(pending_name)
                    body_ctes.add(pending_name)
                scope["with_state"] = "after_body"
                scopes.append(_new_scope(ctes=body_ctes, is_cte_body=True))
                i += 1
                continue
            scope["with_state"] = None
            scope["pending_cte_name"] = None
        elif with_state == "after_body":
            if tkind == "punct" and val == ",":
                scope["with_state"] = "name"
                i += 1
                continue
            scope["with_state"] = None

        if scope["is_cte_cols"]:
            if tkind == "punct" and val == "(":
                scopes.append(_new_scope(ctes=scope["ctes"], is_cte_cols=True))
            elif tkind == "punct" and val == ")" and len(scopes) > 1:
                scopes.pop()
            i += 1
            continue

        if tkind == "punct":
            if val == "(":
                prev = tokens[i - 1] if i > 0 else None
                nxt = tokens[i + 1] if i + 1 < len(tokens) else None
                if scope["expecting"]:
                    scope["expecting"] = False
                    if (
                        nxt is not None
                        and nxt[0] == "word"
                        and nxt[1]
                        in (
                            "select",
                            "with",
                            "values",
                        )
                    ):
                        # Derived-table subquery: `FROM (SELECT ...)`
                        scopes.append(_new_scope(ctes=scope["ctes"]))
                    else:
                        # Grouped table expression: `FROM (a JOIN b ON ...)`
                        scopes.append(
                            _new_scope(in_from_list=True, expecting=True, ctes=scope["ctes"])
                        )
                else:
                    is_func_args = bool(
                        prev is not None
                        and prev[0] == "word"
                        and prev[1] not in _SQL_SUBQUERY_LEADERS
                    )
                    scopes.append(_new_scope(is_func_args=is_func_args, ctes=scope["ctes"]))
            elif val == ")":
                if len(scopes) > 1:
                    popped = scopes.pop()
                    parent = scopes[-1]
                    if popped["is_cte_body"]:
                        pending = parent.get("pending_cte_name")
                        if pending:
                            parent["ctes"].add(pending)
                            parent["pending_cte_name"] = None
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
            if val == "with" and not scope["is_func_args"]:
                scope["with_state"] = "name"
                scope["with_recursive"] = False
                scope["in_from_list"] = False
                scope["expecting"] = False
                i += 1
                continue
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
                i += 1
                continue
            if val in ("on", "using"):
                scope["expecting"] = False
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

        if scope["expecting"] and tkind in ("word", "quoted"):
            rel = val
            is_qualified = False
            if (
                i + 2 < len(tokens)
                and tokens[i + 1] == ("punct", ".")
                and tokens[i + 2][0] != "punct"
            ):
                rel = tokens[i + 2][1]
                is_qualified = True
                i += 2
            nxt = tokens[i + 1] if i + 1 < len(tokens) else None
            # Schema-qualified references (e.g. `main.b`) target physical tables, not CTEs.
            if nxt != ("punct", "(") and (is_qualified or rel not in scope["ctes"]):
                relations.add(rel)
            scope["expecting"] = False
        i += 1
    return relations


def _prepare_layer_table(
    features: list[dict[str, Any]],
    extra_prop_cols: list[str] | None = None,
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
    if extra_prop_cols:
        for key in extra_prop_cols:
            lowered = str(key).lower()
            if lowered not in seen_lower:
                seen_lower.add(lowered)
                prop_cols.append(str(key))
    geom_col = "geom"
    if geom_col.lower() in seen_lower:
        geom_col = "__geolibre_geom"
        suffix = 1
        while geom_col.lower() in seen_lower:
            geom_col = f"__geolibre_geom_{suffix}"
            suffix += 1
    cols = [*prop_cols, geom_col]
    prop_cols_lower = [c.lower() for c in prop_cols]
    rows: list[tuple[Any, ...]] = []
    for feat in features:
        props = feat.get("properties") if isinstance(feat.get("properties"), dict) else {}
        props_lower = {str(k).lower(): v for k, v in props.items()}
        geom = feat.get("geometry")
        geom_json = json.dumps(geom) if isinstance(geom, dict) else None
        row_vals: list[Any] = []
        for col, col_lower in zip(prop_cols, prop_cols_lower, strict=True):
            val = props[col] if col in props else props_lower.get(col_lower)
            if isinstance(val, (dict, list)):
                val = json.dumps(val)
            row_vals.append(val)
        row_vals.append(geom_json)
        rows.append(tuple(row_vals))
    return cols, rows, geom_col


def _validate_with_query_readonly(tokens: list[tuple[str, str]]) -> None:
    """Ensure a ``WITH`` query has read-only CTE bodies and a ``SELECT``/``VALUES`` body."""
    n = len(tokens)
    i = 1  # skip leading "with"
    if i < n and tokens[i] == ("word", "recursive"):
        i += 1
    while i < n:
        if tokens[i][0] not in ("word", "quoted"):
            raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")
        i += 1
        # Optional column list: `cte(col1, col2)`
        if i < n and tokens[i] == ("punct", "("):
            depth = 1
            i += 1
            while i < n and depth > 0:
                if tokens[i] == ("punct", "("):
                    depth += 1
                elif tokens[i] == ("punct", ")"):
                    depth -= 1
                i += 1
        if i >= n or tokens[i] != ("word", "as"):
            raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")
        i += 1
        while i < n and tokens[i][0] == "word" and tokens[i][1] in ("not", "materialized"):
            i += 1
        if i >= n or tokens[i] != ("punct", "("):
            raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")
        # Validate CTE body begins with SELECT, WITH, or VALUES
        body_start = i + 1
        if body_start >= n or not (
            tokens[body_start][0] == "word"
            and tokens[body_start][1] in ("select", "with", "values")
        ):
            raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")
        depth = 1
        i += 1
        while i < n and depth > 0:
            if tokens[i] == ("punct", "("):
                depth += 1
            elif tokens[i] == ("punct", ")"):
                depth -= 1
            i += 1
        if i < n and tokens[i] == ("punct", ","):
            i += 1
            continue
        break
    if i >= n or not (tokens[i][0] == "word" and tokens[i][1] in ("select", "values")):
        raise ValueError("SQL derivation only supports read-only SELECT/WITH queries.")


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
    tokens = _tokenize_sql(sql)
    if tokens and tokens[0] == ("word", "with"):
        _validate_with_query_readonly(tokens)
    return sql.strip().rstrip(";")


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
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value


def _extract_top_level_select_and_from(
    sql: str,
) -> tuple[list[list[tuple[str, str]]], list[str], dict[str, str]]:
    """Extract top-level SELECT projection token lists, FROM table order, and alias map."""
    tokens = _tokenize_sql(sql)
    n = len(tokens)
    # Find the outer SELECT (skipping leading WITH ... CTEs at depth 0).
    depth = 0
    select_idx = -1
    for idx, (tkind, val) in enumerate(tokens):
        if tkind == "punct":
            if val == "(":
                depth += 1
            elif val == ")":
                depth = max(0, depth - 1)
            continue
        if depth == 0 and tkind == "word" and val == "select":
            select_idx = idx
            break
    if select_idx == -1:
        return [], [], {}

    # Skip optional DISTINCT / ALL immediately after SELECT.
    i = select_idx + 1
    if i < n and tokens[i][0] == "word" and tokens[i][1] in ("distinct", "all"):
        i += 1

    # Collect top-level SELECT projection items until top-level FROM / clause terminator.
    items: list[list[tuple[str, str]]] = []
    cur: list[tuple[str, str]] = []
    depth = 0
    from_idx = -1
    while i < n:
        tkind, val = tokens[i]
        if tkind == "punct":
            if val == "(":
                depth += 1
                cur.append((tkind, val))
            elif val == ")":
                depth = max(0, depth - 1)
                cur.append((tkind, val))
            elif val == "," and depth == 0:
                if cur:
                    items.append(cur)
                    cur = []
            elif val == ";" and depth == 0:
                break
            else:
                cur.append((tkind, val))
            i += 1
            continue
        if depth == 0 and tkind == "word" and (val == "from" or val in _SQL_FROM_TERMINATORS):
            if val == "from":
                from_idx = i
            break
        cur.append((tkind, val))
        i += 1
    if cur:
        items.append(cur)

    from_tables: list[str] = []
    alias_map: dict[str, str] = {}
    if from_idx != -1:
        # Walk top-level FROM / JOIN clauses (including parenthesized table joins).
        scopes: list[dict[str, bool]] = [{"in_from": True, "expecting": True, "is_func": False}]
        j = from_idx + 1
        while j < n:
            tkind, val = tokens[j]
            sc = scopes[-1]
            if tkind == "punct":
                if val == "(":
                    nxt = tokens[j + 1] if j + 1 < n else None
                    if sc["expecting"]:
                        sc["expecting"] = False
                        if (
                            nxt is not None
                            and nxt[0] == "word"
                            and nxt[1]
                            in (
                                "select",
                                "with",
                                "values",
                            )
                        ):
                            scopes.append({"in_from": False, "expecting": False, "is_func": False})
                        else:
                            scopes.append({"in_from": True, "expecting": True, "is_func": False})
                    else:
                        scopes.append({"in_from": False, "expecting": False, "is_func": True})
                elif val == ")":
                    if len(scopes) > 1:
                        scopes.pop()
                    else:
                        break
                elif val == "," and sc["in_from"]:
                    sc["expecting"] = True
                elif val == ";" and len(scopes) == 1:
                    break
                j += 1
                continue
            if len(scopes) == 1 and tkind == "word" and val in _SQL_FROM_TERMINATORS:
                break
            if sc["in_from"]:
                if tkind == "word" and val == "join":
                    sc["expecting"] = True
                    j += 1
                    continue
                if tkind == "word" and val in ("on", "using"):
                    sc["expecting"] = False
                    j += 1
                    continue
                if sc["expecting"] and tkind == "word" and val in ("lateral", "only"):
                    j += 1
                    continue
                if sc["expecting"] and tkind in ("word", "quoted"):
                    rel = val
                    if (
                        j + 2 < n
                        and tokens[j + 1] == ("punct", ".")
                        and tokens[j + 2][0] != "punct"
                    ):
                        rel = tokens[j + 2][1]
                        j += 2
                    nxt = tokens[j + 1] if j + 1 < n else None
                    if nxt != ("punct", "("):
                        from_tables.append(rel)
                        alias_map[rel] = rel
                        # Optional `[AS] alias`
                        k = j + 1
                        if k < n and tokens[k] == ("word", "as"):
                            k += 1
                            if k < n and tokens[k][0] in ("word", "quoted"):
                                alias_map[tokens[k][1]] = rel
                                j = k
                        elif (
                            k < n
                            and tokens[k][0] in ("word", "quoted")
                            and tokens[k][1] not in _SQL_ALIAS_STOP_WORDS
                        ):
                            alias_map[tokens[k][1]] = rel
                            j = k
                    sc["expecting"] = False
            j += 1
    return items, from_tables, alias_map


def _strip_select_alias(item: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """Return the expression tokens of a SELECT item without trailing ``[AS] alias``."""
    # Find trailing top-level `AS ident`
    depth = 0
    for idx in range(len(item) - 1, -1, -1):
        tkind, val = item[idx]
        if tkind == "punct":
            if val == ")":
                depth += 1
            elif val == "(":
                depth = max(0, depth - 1)
            continue
        if depth == 0 and tkind == "word" and val == "as" and idx == len(item) - 2:
            return item[:idx]
    # Implicit alias without AS: `<expr> ident` where `<expr>` ends with ident or `)`
    if (
        len(item) >= 2
        and item[-1][0] in ("word", "quoted")
        and item[-2][0] != "punct"
        and item[-1][1] not in ("asc", "desc", "end", "null", "true", "false")
    ) or (len(item) >= 2 and item[-1][0] in ("word", "quoted") and item[-2] == ("punct", ")")):
        return item[:-1]
    return item


_GEOJSON_GEOMETRY_TYPES = frozenset(
    {
        "Point",
        "MultiPoint",
        "LineString",
        "MultiLineString",
        "Polygon",
        "MultiPolygon",
        "GeometryCollection",
    }
)


def _is_geojson_geometry_cell(raw: Any) -> bool:
    if raw is None:
        return True
    if isinstance(raw, dict):
        return raw.get("type") in _GEOJSON_GEOMETRY_TYPES
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return False
        try:
            parsed = json.loads(s)
        except json.JSONDecodeError:
            return False
        return isinstance(parsed, dict) and parsed.get("type") in _GEOJSON_GEOMETRY_TYPES
    return False


def _resolve_sql_geometry_column_index(
    sql: str,
    columns: list[str],
    table_schemas: dict[str, tuple[list[str], str]],
    rows: list[tuple[Any, ...]] | None = None,
) -> int | None:
    """Resolve the exact result column index carrying GeoLibre geometry, if any.

    Uses the top-level SELECT projection and per-table registered schemas so:
    - ``SELECT geom AS geometry FROM cities`` decodes feature geometry.
    - ``SELECT a.geom FROM a CROSS JOIN b`` preserves user property ``a.geom``
      when ``a``'s generated geometry column is ``__geolibre_geom`` even though
      ``b``'s generated geometry column is ``geom``.
    - ``SELECT * FROM cities`` decodes the table's generated geometry column
      while preserving user ``geometry`` or ``geom`` properties.
    """
    if not columns or not table_schemas:
        return None

    items, from_tables, alias_map = _extract_top_level_select_and_from(sql)
    table_geom_col = {t: gcol.lower() for t, (_cols, gcol) in table_schemas.items()}
    table_prop_cols = {
        t: {c.lower() for c in cols if c.lower() != gcol.lower()}
        for t, (cols, gcol) in table_schemas.items()
    }

    geom_indices: list[int] = []
    if items:
        # Compute how many result columns non-wildcard items consume so we can
        # accurately align wildcard (`*` / `t.*`) expansions.
        col_idx = 0
        aligned = True
        for item in items:
            if col_idx >= len(columns):
                aligned = False
                break
            if item == [("punct", "*")]:
                if from_tables and all(t in table_schemas for t in from_tables):
                    expanded: list[tuple[str, str]] = [
                        (t, c) for t in from_tables for c in table_schemas[t][0]
                    ]
                    if col_idx + len(expanded) <= len(columns):
                        for offset, (t, cname) in enumerate(expanded):
                            if cname.lower() == table_geom_col[t]:
                                geom_indices.append(col_idx + offset)
                        col_idx += len(expanded)
                        continue
                aligned = False
                break
            if (
                len(item) == 3
                and item[0][0] in ("word", "quoted")
                and item[1] == ("punct", ".")
                and item[2] == ("punct", "*")
            ):
                real_tbl = alias_map.get(item[0][1], item[0][1])
                if real_tbl in table_schemas:
                    t_cols, t_gcol = table_schemas[real_tbl]
                    if col_idx + len(t_cols) <= len(columns):
                        for offset, cname in enumerate(t_cols):
                            if cname.lower() == t_gcol.lower():
                                geom_indices.append(col_idx + offset)
                        col_idx += len(t_cols)
                        continue
                aligned = False
                break

            expr = _strip_select_alias(item)
            if (
                len(expr) == 3
                and expr[0][0] in ("word", "quoted")
                and expr[1] == ("punct", ".")
                and expr[2][0] in ("word", "quoted")
            ):
                real_tbl = alias_map.get(expr[0][1], expr[0][1])
                col_ref = expr[2][1]
                if real_tbl in table_geom_col and col_ref == table_geom_col[real_tbl]:
                    geom_indices.append(col_idx)
            elif len(expr) == 1 and expr[0][0] in ("word", "quoted"):
                col_ref = expr[0][1]
                active_tables = [t for t in from_tables if t in table_schemas]
                if not active_tables:
                    active_tables = list(table_schemas)
                is_geom_in_some = any(table_geom_col[t] == col_ref for t in active_tables)
                is_prop_in_some = any(col_ref in table_prop_cols[t] for t in active_tables)
                if is_geom_in_some and not is_prop_in_some:
                    geom_indices.append(col_idx)
            else:
                # Complex expression (e.g. ST_AsGeoJSON(...)): treat as geometry if it
                # calls a spatial function and outputs to a standard geometry column name.
                out_lower = columns[col_idx].lower()
                has_spatial_fn = any(tk == "word" and tv.startswith("st_") for tk, tv in expr)
                if has_spatial_fn and (
                    out_lower in ("geom", "geometry", "wkb_geometry")
                    or out_lower.startswith("__geolibre_geom")
                ):
                    geom_indices.append(col_idx)
            col_idx += 1

        if aligned and col_idx == len(columns):
            if not geom_indices:
                return None
            # Prefer generated __geolibre_geom* columns if multiple geometry columns exist.
            for idx in reversed(geom_indices):
                if columns[idx].lower().startswith("__geolibre_geom"):
                    return idx
            return geom_indices[-1]

    # Fallback (e.g. CTE / subquery `SELECT * FROM cte`): only match generated
    # geometry column names that are NOT also user property columns on any table,
    # and verify that non-null values in the candidate column actually look like
    # GeoJSON geometries (so `WITH c AS (SELECT 'label' AS geom ...) SELECT * FROM c`
    # preserves the literal property instead of discarding it).
    all_prop_cols = set().union(*table_prop_cols.values()) if table_prop_cols else set()
    safe_geom_cols = {gcol for gcol in table_geom_col.values() if gcol not in all_prop_cols}

    def _column_looks_like_geometry(col_i: int) -> bool:
        if rows is None:
            return True
        for row in rows:
            val = row[col_i]
            if val is not None and not _is_geojson_geometry_cell(val):
                return False
        return True

    for idx in range(len(columns) - 1, -1, -1):
        col_lower = columns[idx].lower()
        if (
            col_lower in safe_geom_cols
            and col_lower.startswith("__geolibre_geom")
            and _column_looks_like_geometry(idx)
        ):
            return idx
    for idx in range(len(columns) - 1, -1, -1):
        if columns[idx].lower() in safe_geom_cols and _column_looks_like_geometry(idx):
            return idx
    return None


def _rows_to_features(
    columns: list[str],
    rows: list[tuple[Any, ...]],
    *,
    geom_idx: int | None = None,
    out_prop_cols: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Reconstruct GeoJSON features from SQL query result rows.

    De-duplicates colliding non-geometry output column names (for example
    ``SELECT a.name, b.name`` -> ``name``, ``name_1``) so earlier columns are
    not silently overwritten.
    """
    prop_keys: list[str | None] = []
    used_keys: set[str] = set()
    for idx, col in enumerate(columns):
        if idx == geom_idx:
            prop_keys.append(None)
            continue
        key = col
        if key in used_keys:
            suffix = 1
            while f"{col}_{suffix}" in used_keys:
                suffix += 1
            key = f"{col}_{suffix}"
        used_keys.add(key)
        prop_keys.append(key)

    if out_prop_cols is not None:
        out_prop_cols.clear()
        out_prop_cols.extend(k for k in prop_keys if k is not None)

    features: list[dict[str, Any]] = []
    for row in rows:
        geom: dict[str, Any] | None = None
        props: dict[str, Any] = {}
        for idx, prop_key in enumerate(prop_keys):
            raw = row[idx]
            if prop_key is None:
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
            props[prop_key] = _normalize_sql_scalar(raw)
        features.append({"type": "Feature", "geometry": geom, "properties": props})
    return features


_DEFAULT_SQL_TIMEOUT_SECONDS = 30.0
_DEFAULT_SQLITE_PROGRESS_INTERVAL = 10_000
_DEFAULT_SQLITE_MAX_STEPS: int | None = None
_DEFAULT_DUCKDB_MEMORY_LIMIT = "256MB"
_DUCKDB_MEMORY_LIMIT_RE = re.compile(r"^[1-9]\d*(?:[KMGTP]i?B|B)$", re.IGNORECASE)


def _resolve_duckdb_memory_limit() -> str:
    """Return the validated DuckDB ``memory_limit`` setting."""
    raw = os.environ.get("GEOLIBRE_SQL_MEMORY_LIMIT", "").strip()
    if not raw:
        return _DEFAULT_DUCKDB_MEMORY_LIMIT
    if not _DUCKDB_MEMORY_LIMIT_RE.fullmatch(raw):
        raise ValueError(
            f"Invalid GEOLIBRE_SQL_MEMORY_LIMIT '{raw}'; expected a size like '256MB' or '1GB'."
        )
    return raw


def _get_layer_features(layer: dict[str, Any]) -> list[dict[str, Any]]:
    """Return layer features from top-level ``geojson`` or ``metadata.embeddedGeoJSON``."""
    fc = layer.get("geojson")
    if isinstance(fc, dict) and isinstance(fc.get("features"), list):
        return fc["features"]
    meta = layer.get("metadata")
    if isinstance(meta, dict):
        emb = meta.get("embeddedGeoJSON")
        if isinstance(emb, dict) and isinstance(emb.get("features"), list):
            return emb["features"]
    return []


def _execute_sql_with_duckdb(
    sql: str,
    tables: list[tuple[str, list[dict[str, Any]]]],
    *,
    timeout_seconds: float = _DEFAULT_SQL_TIMEOUT_SECONDS,
    extra_cols_by_table: dict[str, list[str]] | None = None,
    out_prop_cols: list[str] | None = None,
) -> list[dict[str, Any]]:
    import duckdb  # type: ignore[import-untyped]

    conn = duckdb.connect(":memory:")
    conn_lock = threading.Lock()
    closed = False
    timer: threading.Timer | None = None
    timed_out = False

    def _interrupt() -> None:
        nonlocal timed_out
        with conn_lock:
            if closed:
                return
            timed_out = True
            try:
                conn.interrupt()
            except Exception:
                pass

    try:
        # Load an already-installed local DuckDB spatial extension (never download)
        # before locking configuration and disabling external access.
        spatial_loaded = False
        try:
            conn.execute("LOAD spatial")
            spatial_loaded = True
        except Exception:
            spatial_loaded = False

        memory_limit = _resolve_duckdb_memory_limit()
        conn.execute(f"SET memory_limit = '{memory_limit}'")
        conn.execute("SET enable_external_access = false")
        conn.execute("SET lock_configuration = true")
        table_schemas: dict[str, tuple[list[str], str]] = {}
        for table_name, features in tables:
            extra_cols = (
                extra_cols_by_table.get(table_name.lower()) if extra_cols_by_table else None
            )
            cols, rows, geom_col = _prepare_layer_table(features, extra_prop_cols=extra_cols)
            table_schemas[table_name.lower()] = (cols, geom_col)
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
        if not hasattr(conn, "extract_statements"):
            raise RuntimeError(
                "Installed duckdb version does not support extract_statements() required for "
                "single-statement verification; upgrade duckdb."
            )
        stmts = conn.extract_statements(sql)
        if len(stmts) != 1 or stmts[0].type != duckdb.StatementType.SELECT:
            raise ValueError("SQL derivation must contain a single SELECT statement.")
        if timeout_seconds > 0:
            timer = threading.Timer(timeout_seconds, _interrupt)
            timer.daemon = True
            timer.start()
        try:
            cursor = conn.execute(sql)
            columns = [desc[0] for desc in (cursor.description or ())]
            result_rows = cursor.fetchall()
        except Exception as exc:
            if timed_out:
                raise TimeoutError(
                    f"SQL derivation timed out after {timeout_seconds:.1f}s."
                ) from exc
            if "out of memory" in str(exc).lower():
                raise MemoryError(
                    f"SQL derivation exceeded DuckDB memory_limit ({memory_limit}); "
                    f"set GEOLIBRE_SQL_MEMORY_LIMIT to raise the cap: {exc}"
                ) from exc
            if not spatial_loaded and "st_" in str(exc).lower():
                raise ValueError(
                    f"SQL derivation requires the DuckDB 'spatial' extension, which is not "
                    f"installed locally: {exc}"
                ) from exc
            raise
        geom_idx = _resolve_sql_geometry_column_index(sql, columns, table_schemas, rows=result_rows)
        return _rows_to_features(
            columns, result_rows, geom_idx=geom_idx, out_prop_cols=out_prop_cols
        )
    finally:
        if timer is not None:
            timer.cancel()
        with conn_lock:
            closed = True
            conn.close()


def _execute_sql_with_sqlite(
    sql: str,
    tables: list[tuple[str, list[dict[str, Any]]]],
    *,
    timeout_seconds: float = _DEFAULT_SQL_TIMEOUT_SECONDS,
    max_steps: int | None = _DEFAULT_SQLITE_MAX_STEPS,
    extra_cols_by_table: dict[str, list[str]] | None = None,
    out_prop_cols: list[str] | None = None,
) -> list[dict[str, Any]]:
    conn = sqlite3.connect(":memory:")
    steps = 0
    deadline = time.monotonic() + timeout_seconds if timeout_seconds > 0 else float("inf")
    aborted_reason: str | None = None

    def _progress_handler() -> int:
        nonlocal steps, aborted_reason
        steps += 1
        if max_steps is not None and steps > max_steps:
            aborted_reason = (
                f"SQL derivation exceeded sqlite3 fallback operation budget ({max_steps} ticks); "
                "install duckdb (`pip install duckdb`) for larger queries."
            )
            return 1
        if time.monotonic() > deadline:
            aborted_reason = (
                f"SQL derivation timed out after {timeout_seconds:.1f}s in sqlite3 fallback; "
                "install duckdb (`pip install duckdb`) or bound recursive queries."
            )
            return 1
        return 0

    try:
        table_schemas: dict[str, tuple[list[str], str]] = {}
        for table_name, features in tables:
            extra_cols = (
                extra_cols_by_table.get(table_name.lower()) if extra_cols_by_table else None
            )
            cols, rows, geom_col = _prepare_layer_table(features, extra_prop_cols=extra_cols)
            table_schemas[table_name.lower()] = (cols, geom_col)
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
        conn.set_progress_handler(_progress_handler, _DEFAULT_SQLITE_PROGRESS_INTERVAL)
        try:
            cursor = conn.execute(sql)
            columns = [desc[0] for desc in (cursor.description or ())]
            result_rows = cursor.fetchall()
        except sqlite3.OperationalError as exc:
            if aborted_reason is not None:
                raise TimeoutError(aborted_reason) from exc
            raise
        geom_idx = _resolve_sql_geometry_column_index(sql, columns, table_schemas, rows=result_rows)
        return _rows_to_features(
            columns, result_rows, geom_idx=geom_idx, out_prop_cols=out_prop_cols
        )
    finally:
        conn.set_progress_handler(None, 0)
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
    known_columns_by_layer_id: dict[str, list[str]] | None = None,
    out_prop_cols: list[str] | None = None,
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
    extra_cols_by_table: dict[str, list[str]] = {}
    input_count = 0
    for src_layer, table_name in assigned:
        if table_name.lower() not in referenced_rels:
            continue
        feats = _get_layer_features(src_layer)
        tables.append((table_name, feats))
        src_id = str(src_layer.get("id") or "")
        if known_columns_by_layer_id and src_id in known_columns_by_layer_id:
            extra_cols_by_table[table_name.lower()] = known_columns_by_layer_id[src_id]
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
        out_features = _execute_sql_with_duckdb(
            validated_sql,
            tables,
            extra_cols_by_table=extra_cols_by_table,
            out_prop_cols=out_prop_cols,
        )
    else:
        try:
            out_features = _execute_sql_with_sqlite(
                validated_sql,
                tables,
                extra_cols_by_table=extra_cols_by_table,
                out_prop_cols=out_prop_cols,
            )
        except sqlite3.Error as exc:
            raise ValueError(
                f"SQL derivation on layer '{layer_id}' failed under sqlite3 fallback: {exc}. "
                "Install duckdb (`pip install duckdb`) for full DuckDB SQL syntax."
            ) from exc
    return input_count, out_features


def _point_on_segment(
    x: float,
    y: float,
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    eps: float = 1e-12,
) -> bool:
    if (
        x < min(x1, x2) - eps
        or x > max(x1, x2) + eps
        or y < min(y1, y2) - eps
        or y > max(y1, y2) + eps
    ):
        return False
    dx = x2 - x1
    dy = y2 - y1
    seg_len = math.hypot(dx, dy)
    if seg_len <= eps:
        return math.hypot(x - x1, y - y1) <= eps
    cross = abs((x - x1) * dy - (y - y1) * dx)
    return (cross / seg_len) <= eps


def _point_on_ring(x: float, y: float, ring: list[Any]) -> bool:
    n = len(ring)
    if n < 2:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = float(ring[i][0]), float(ring[i][1])
        xj, yj = float(ring[j][0]), float(ring[j][1])
        if _point_on_segment(x, y, xj, yj, xi, yi):
            return True
        j = i
    return False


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
        exterior = coords[0]
        if _point_on_ring(x, y, exterior):
            return True
        if not _point_in_ring(x, y, exterior):
            return False
        for hole in coords[1:]:
            if _point_on_ring(x, y, hole):
                return True
            if _point_in_ring(x, y, hole):
                return False
        return True
    if gtype == "MultiPolygon" and isinstance(coords, list):
        return any(
            _point_in_polygon_geom(x, y, {"type": "Polygon", "coordinates": poly})
            for poly in coords
        )
    return False


def _ensure_valid_shapely_geom(geom: Any) -> Any:
    if getattr(geom, "is_valid", True):
        return geom
    try:
        from shapely.validation import make_valid  # type: ignore[import-untyped]

        return make_valid(geom)
    except Exception:
        return geom.buffer(0)


def _tuples_to_lists(obj: Any) -> Any:
    if isinstance(obj, tuple):
        return [_tuples_to_lists(item) for item in obj]
    if isinstance(obj, list):
        return [_tuples_to_lists(item) for item in obj]
    if isinstance(obj, dict):
        return {k: _tuples_to_lists(v) for k, v in obj.items()}
    return obj


def _clip_features(
    features: list[dict[str, Any]], overlay_features: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    if not overlay_features:
        return []
    try:
        from shapely.errors import GEOSException  # type: ignore[import-untyped]
        from shapely.geometry import mapping, shape  # type: ignore[import-untyped]
        from shapely.ops import unary_union  # type: ignore[import-untyped]

        clip_shapes = [
            _ensure_valid_shapely_geom(shape(feat["geometry"]))
            for feat in overlay_features
            if isinstance(feat.get("geometry"), dict)
        ]
        if not clip_shapes:
            return []
        mask = _ensure_valid_shapely_geom(unary_union(clip_shapes))
        out: list[dict[str, Any]] = []
        for idx, feat in enumerate(features):
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            try:
                src_geom = _ensure_valid_shapely_geom(shape(geom))
                clipped = src_geom.intersection(mask)
            except GEOSException as exc:
                warnings.warn(
                    f"Skipping feature {feat.get('id', idx)} during clip due to GEOS error: {exc}",
                    UserWarning,
                    stacklevel=2,
                )
                continue
            filtered = _filter_intersection_by_dimension(clipped, _shapely_geom_dimension(src_geom))
            if filtered is None or filtered.is_empty:
                continue
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": _tuples_to_lists(mapping(filtered)),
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
                    isinstance(coords, (list, tuple))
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


def _collect_feature_prop_cols(features: list[dict[str, Any]]) -> list[str]:
    cols: list[str] = []
    seen: set[str] = set()
    for feat in features:
        props = feat.get("properties") if isinstance(feat, dict) else None
        if not isinstance(props, dict):
            continue
        for key in props:
            kl = str(key).lower()
            if kl not in seen:
                seen.add(kl)
                cols.append(str(key))
    return cols


def _build_intersection_overlay_key_map(src_cols: list[str], ov_cols: list[str]) -> dict[str, str]:
    """Map overlay property names matching desktop intersection collision rules.

    Keeps an overlay key unchanged when its lowercased name is not taken by the
    source layer; otherwise uses ``<key>_right``, ``<key>_right_2``, ... until free.
    """
    taken = {c.lower() for c in src_cols}
    key_map: dict[str, str] = {}
    for key in ov_cols:
        if key.lower() not in taken:
            key_map[key] = key
            taken.add(key.lower())
        else:
            cand = f"{key}_right"
            suffix = 2
            while cand.lower() in taken:
                cand = f"{key}_right_{suffix}"
                suffix += 1
            key_map[key] = cand
            taken.add(cand.lower())
    return key_map


def _shapely_geom_dimension(geom: Any) -> int:
    gtype = getattr(geom, "geom_type", "")
    if gtype in ("Point", "MultiPoint"):
        return 0
    if gtype in ("LineString", "MultiLineString", "LinearRing"):
        return 1
    if gtype in ("Polygon", "MultiPolygon"):
        return 2
    if gtype == "GeometryCollection":
        dims = [_shapely_geom_dimension(sub) for sub in getattr(geom, "geoms", ())]
        return max(dims) if dims else -1
    return -1


def _filter_intersection_by_dimension(inter: Any, expected_dim: int) -> Any | None:
    if inter.is_empty:
        return None
    if expected_dim < 0:
        return inter
    if getattr(inter, "geom_type", "") == "GeometryCollection":
        from shapely.ops import unary_union  # type: ignore[import-untyped]

        kept = [sub for sub in inter.geoms if _shapely_geom_dimension(sub) == expected_dim]
        if not kept:
            return None
        return kept[0] if len(kept) == 1 else unary_union(kept)
    return inter if _shapely_geom_dimension(inter) == expected_dim else None


def _intersect_features(
    features: list[dict[str, Any]], overlay_features: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Pairwise geometric intersection merging properties with desktop ``_right`` naming."""
    if not overlay_features:
        return []

    src_cols = _collect_feature_prop_cols(features)
    ov_cols = _collect_feature_prop_cols(overlay_features)
    ov_key_map = _build_intersection_overlay_key_map(src_cols, ov_cols)

    def _merge_props(left: Any, right: Any) -> dict[str, Any]:
        merged = copy.deepcopy(left) if isinstance(left, dict) else {}
        if isinstance(right, dict):
            for k, v in right.items():
                mapped_key = ov_key_map.get(str(k), str(k))
                merged[mapped_key] = copy.deepcopy(v)
        return merged

    try:
        from shapely import STRtree  # type: ignore[import-untyped]
        from shapely.errors import GEOSException  # type: ignore[import-untyped]
        from shapely.geometry import mapping, shape  # type: ignore[import-untyped]

        ov_pairs = [
            (_ensure_valid_shapely_geom(shape(f["geometry"])), f.get("properties"))
            for f in overlay_features
            if isinstance(f.get("geometry"), dict)
        ]
        if not ov_pairs:
            return []
        ov_geoms = [pair[0] for pair in ov_pairs]
        tree = STRtree(ov_geoms)
        out: list[dict[str, Any]] = []
        for idx, feat in enumerate(features):
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            try:
                src_geom = _ensure_valid_shapely_geom(shape(geom))
            except GEOSException as exc:
                warnings.warn(
                    f"Skipping feature {feat.get('id', idx)} during intersection: {exc}",
                    UserWarning,
                    stacklevel=2,
                )
                continue
            src_dim = _shapely_geom_dimension(src_geom)
            cand_indices = tree.query(src_geom, predicate="intersects")
            for ov_idx in cand_indices:
                ov_geom, ov_props = ov_pairs[int(ov_idx)]
                try:
                    inter = src_geom.intersection(ov_geom)
                except GEOSException:
                    continue
                expected_dim = min(src_dim, _shapely_geom_dimension(ov_geom))
                filtered = _filter_intersection_by_dimension(inter, expected_dim)
                if filtered is None or filtered.is_empty:
                    continue
                out.append(
                    {
                        "type": "Feature",
                        "id": feat.get("id"),
                        "geometry": _tuples_to_lists(mapping(filtered)),
                        "properties": _merge_props(feat.get("properties"), ov_props),
                    }
                )
        return out
    except ImportError:
        out = []
        for feat in features:
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            gtype = geom.get("type")
            if gtype == "Point":
                coords = geom.get("coordinates")
                if not isinstance(coords, (list, tuple)) or len(coords) < 2:
                    continue
                px, py = float(coords[0]), float(coords[1])
                for ov in overlay_features:
                    og = ov.get("geometry")
                    if not isinstance(og, dict):
                        continue
                    ov_type = og.get("type")
                    if ov_type not in ("Polygon", "MultiPolygon"):
                        raise RuntimeError(
                            f"Intersecting with '{ov_type}' overlay geometries requires shapely: "
                            "pip install 'geolibre[vector]'"
                        )
                    if _point_in_polygon_geom(px, py, og):
                        out.append(
                            {
                                "type": "Feature",
                                "id": feat.get("id"),
                                "geometry": copy.deepcopy(geom),
                                "properties": _merge_props(
                                    feat.get("properties"), ov.get("properties")
                                ),
                            }
                        )
            else:
                raise RuntimeError(
                    f"Intersecting '{gtype}' geometries requires shapely: "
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
) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]], set[str]]:
    """Resolve ``$param:`` refs and ``parameterBindings`` once for planning and execution.

    Returns ``(resolved_params, synthetic_overlay_features, cleared_aoi_keys)``.
    """
    raw_params = (
        derivation.get("parameters") if isinstance(derivation.get("parameters"), dict) else {}
    )
    resolved_params = resolve_param_refs(raw_params, effective_params)
    synthetic_overlay_features: dict[str, list[dict[str, Any]]] = {}
    cleared_aoi_keys: set[str] = set()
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
                    cleared_aoi_keys.add(param_key)
            else:
                resolved_params[param_key] = copy.deepcopy(bound_val)
    return resolved_params, synthetic_overlay_features, cleared_aoi_keys


def _collect_graph_output_names(
    graph: dict[str, Any],
    effective_params: dict[str, Any],
    resolve_param_value: Callable[[Any, dict[str, Any]], Any],
) -> list[str]:
    """Return output names that ``_execute_model_graph`` will register for ``graph``."""
    nodes = graph.get("nodes") if isinstance(graph.get("nodes"), list) else []
    edges = graph.get("edges") if isinstance(graph.get("edges"), list) else []
    outgoing: set[str] = set()
    for edge in edges:
        if not isinstance(edge, dict):
            continue
        src = (
            edge.get("from")
            or edge.get("from_node")
            or edge.get("source")
            or edge.get("fromNodeId")
        )
        if isinstance(src, str) and src:
            outgoing.add(src)
    output_names: list[str] = []
    tool_ids: list[str] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        kind = str(node.get("kind") or "").strip().lower()
        if kind == "output":
            raw_name = node.get("name") or nid
            try:
                resolved = str(resolve_param_value(raw_name, effective_params))
            except ValueError:
                resolved = str(raw_name)
            if resolved:
                output_names.append(resolved)
        elif kind == "tool" and nid:
            tool_ids.append(nid)
    if not output_names and tool_ids:
        sinks = [nid for nid in tool_ids if nid not in outgoing]
        output_names.extend(sinks or [tool_ids[-1]])
    return output_names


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
    external_producers: dict[str, list[tuple[str, Any]]] | None = None,
    strict: bool = True,
) -> tuple[list[str], list[tuple[str, Any]]]:
    """Collect effective upstream layer IDs and external producer units for a model graph.

    Accounts for ``--input`` overrides, legacy ``--param <nodeId>=...`` layer
    overrides, ``$param:`` bindings, and incoming-edge precedence on tool nodes
    (ignoring saved ``parameters.layer`` when an incoming edge supplies input).
    """
    layer_ids: list[str] = []
    producer_units: list[tuple[str, Any]] = []

    def _maybe_record_ref(ref: Any, *, must_exist: bool) -> None:
        if not isinstance(ref, str) or not ref.strip():
            return
        cleaned = ref.strip()
        target = resolve_layer_ref(
            cleaned, layers_by_id, layers_by_name, f"Derived layer '{layer_id}'"
        )
        if target is not None:
            layer_ids.append(str(target["id"]))
        elif external_producers and cleaned in external_producers:
            producer_units.extend(external_producers[cleaned])
        elif must_exist and strict:
            raise ValueError(
                f"Derived layer '{layer_id}' depends on unknown upstream layer '{cleaned}'."
            )

    def _walk(subgraph: Any, depth: int = 0) -> None:
        if depth > 32 or not isinstance(subgraph, dict):
            return
        nodes = subgraph.get("nodes")
        if not isinstance(nodes, list):
            return
        edges = subgraph.get("edges") if isinstance(subgraph.get("edges"), list) else []
        incoming_targets: set[str] = set()
        for edge in edges:
            if not isinstance(edge, dict):
                continue
            dst = (
                edge.get("to") or edge.get("to_node") or edge.get("target") or edge.get("toNodeId")
            )
            if isinstance(dst, str) and dst:
                incoming_targets.add(dst)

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
                # Execution prefers incoming edges over saved `parameters.layer`.
                if nid and nid in incoming_targets:
                    body = node.get("body")
                    if isinstance(body, dict):
                        _walk(body, depth + 1)
                    continue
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
                _walk(body, depth + 1)

    _walk(graph)
    return list(dict.fromkeys(layer_ids)), list(dict.fromkeys(producer_units))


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
    app_params_by_id: dict[str, dict[str, Any]] | None = None,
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

    known_app_params = app_params_by_id or {}
    for binding_key, app_param_id in bindings.items():
        if not isinstance(app_param_id, str) or not app_param_id.strip():
            continue
        if app_param_id not in effective_params and app_param_id not in known_app_params:
            raise ValueError(
                f"Derived layer '{layer_id}' binds '{binding_key}' to unknown parameter "
                f"'{app_param_id}'."
            )
        param_def = known_app_params.get(app_param_id)
        bound_val = copy.deepcopy(
            effective_params.get(app_param_id, param_def.get("value") if param_def else None)
        )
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
    ordinary_models: list[dict[str, Any]] | None = None,
    default_input_layer_id: str | None = None,
    run_ordinary_model: Callable[[dict[str, Any]], list[Any] | None] | None = None,
    per_model_parameters: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[Any], list[dict[str, Any]], list[dict[str, Any]] | None]:
    """Schedule and execute reactive ``layer.derivation`` specs and ordinary models.

    Schedules both active derived layers and unclaimed ordinary models in one
    dependency-respecting topological order so:
    - An ordinary model reading a derived layer runs after that layer refreshes.
    - A derived layer reading a named output produced by an ordinary model runs
      after that ordinary model executes.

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

    ordinary_list = list(ordinary_models or [])
    if not derived_layers:
        early_summaries: list[Any] = []
        if run_ordinary_model is not None:
            for item in ordinary_list:
                m_summaries = run_ordinary_model(item)
                if m_summaries:
                    early_summaries.extend(m_summaries)
        return early_summaries, [], None

    models_by_id: dict[str, dict[str, Any]] = {}
    for models_key in ("processingModels", "models"):
        raw_models = payload.get(models_key)
        if isinstance(raw_models, list):
            for model in raw_models:
                if isinstance(model, dict) and isinstance(model.get("id"), str):
                    models_by_id[model["id"]] = model

    # 1. Pre-plan model-graph derivations and discover named outputs produced by
    #    both unclaimed ordinary models and claimed model-graph derivations so
    #    cross-surface dependencies can be scheduled in one topological pass.
    external_producers: dict[str, list[tuple[str, Any]]] = {}
    ordinary_by_idx: dict[int, dict[str, Any]] = {}
    for item in ordinary_list:
        m_idx = int(item["index"])
        ordinary_by_idx[m_idx] = item
        if item.get("is_graph") and isinstance(item.get("graph"), dict):
            for out_name in _collect_graph_output_names(
                item["graph"], item["model_params"], resolve_param_value
            ):
                external_producers.setdefault(out_name, []).append(("model", m_idx))

    planned_vector_params: dict[
        str, tuple[dict[str, Any], dict[str, list[dict[str, Any]]], set[str]]
    ] = {}
    planned_sql_tables: dict[str, list[tuple[dict[str, Any], str]]] = {}
    planned_model_graphs: dict[
        str, tuple[dict[str, Any] | None, dict[str, Any], dict[str, Any], set[str]]
    ] = {}

    for layer in derived_layers:
        lid = str(layer["id"])
        derivation = layer["derivation"]
        kind = str(derivation.get("kind") or "").strip()
        if kind == "model-graph":
            model_rec, raw_graph = _resolve_derivation_model(lid, derivation, models_by_id)
            model_defaults: dict[str, Any] = {}
            if isinstance(model_rec, dict):
                collect_param_defaults(model_rec.get("parameters"), model_defaults)
            # Precedence: project defaults < model defaults < CLI overrides
            base_model_params = {**project_defaults, **model_defaults, **cli_overrides}
            graph_copy = copy.deepcopy(raw_graph)
            bindings = derivation.get("parameterBindings")
            graph_params = (
                _apply_model_graph_bindings(
                    graph_copy,
                    bindings,
                    base_model_params,
                    lid,
                    app_params_by_id=app_params_by_id,
                )
                if isinstance(bindings, dict)
                else dict(base_model_params)
            )
            # Keep CLI node-input overrides out of declared_param_names so
            # `--param <inputNodeId>=<layer>` does not trigger false ambiguity.
            binding_declared = (
                {k for k in bindings if isinstance(k, str) and "." not in k}
                if isinstance(bindings, dict)
                else set()
            )
            model_declared = set(declared_param_names) | set(model_defaults) | binding_declared
            planned_model_graphs[lid] = (model_rec, graph_copy, graph_params, model_declared)
            for out_name in _collect_graph_output_names(
                graph_copy, graph_params, resolve_param_value
            ):
                external_producers.setdefault(out_name, []).append(("derivation", lid))

    # 2. Build unified dependency edges over derived layers + ordinary models.
    upstream_by_layer: dict[str, list[str]] = {}
    unit_deps: dict[tuple[str, Any], list[tuple[str, Any]]] = {}
    unit_priority: dict[tuple[str, Any], tuple[int, int]] = {}

    for d_idx, layer in enumerate(derived_layers):
        lid = str(layer["id"])
        unit: tuple[str, Any] = ("derivation", lid)
        unit_priority[unit] = (0, d_idx)
        derivation = layer["derivation"]
        kind = str(derivation.get("kind") or "").strip()
        upstream_ids: list[str] = []
        dep_units: list[tuple[str, Any]] = []

        if kind == "vector-tool":
            resolved_params, synthetic_overlays, cleared_aoi_keys = _resolve_vector_tool_params(
                lid,
                derivation,
                effective_params=effective_params,
                app_params_by_id=app_params_by_id,
                resolve_param_refs=resolve_param_refs,
            )
            planned_vector_params[lid] = (resolved_params, synthetic_overlays, cleared_aoi_keys)
            for param_key, val in resolved_params.items():
                if param_key not in _VECTOR_TOOL_LAYER_PARAM_KEYS:
                    continue
                refs = val if isinstance(val, list) else [val]
                for ref in refs:
                    if not isinstance(ref, str) or not ref.strip():
                        continue
                    if ref in synthetic_overlays:
                        continue
                    cleaned = ref.strip()
                    target = resolve_layer_ref(
                        cleaned, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is not None:
                        upstream_ids.append(str(target["id"]))
                    elif cleaned in external_producers:
                        dep_units.extend(external_producers[cleaned])
                    else:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{ref}'."
                        )
            for uid in derivation.get("upstreamLayerIds") or ():
                if isinstance(uid, str) and uid.strip():
                    cleaned = uid.strip()
                    target = resolve_layer_ref(
                        cleaned, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is not None:
                        upstream_ids.append(str(target["id"]))
                    elif cleaned in external_producers:
                        dep_units.extend(external_producers[cleaned])
                    else:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{uid}'."
                        )

        elif kind == "sql-query":
            for uid in derivation.get("upstreamLayerIds") or ():
                if isinstance(uid, str) and uid.strip():
                    cleaned = uid.strip()
                    target = resolve_layer_ref(
                        cleaned, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                    )
                    if target is not None:
                        upstream_ids.append(str(target["id"]))
                    elif cleaned in external_producers:
                        dep_units.extend(external_producers[cleaned])
                    else:
                        raise ValueError(
                            f"Derived layer '{lid}' depends on unknown upstream layer '{uid}'."
                        )
            assigned_for_query = assign_sql_table_names(layers, exclude_layer_id=lid)
            planned_sql_tables[lid] = assigned_for_query
            raw_sql = derivation.get("sql")
            if isinstance(raw_sql, str) and raw_sql.strip():
                referenced_rels = _extract_sql_relation_names(raw_sql)
                for src_layer, table_name in assigned_for_query:
                    if table_name.lower() in referenced_rels:
                        upstream_ids.append(str(src_layer["id"]))

        elif kind == "model-graph":
            _model_rec, graph_copy, graph_params, _model_declared = planned_model_graphs[lid]
            g_layer_ids, g_producers = _collect_graph_input_refs(
                graph_copy,
                effective_params=graph_params,
                cli_overrides=cli_overrides,
                node_inputs=node_inputs,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                resolve_layer_ref=resolve_layer_ref,
                resolve_param_value=resolve_param_value,
                layer_id=lid,
                external_producers=external_producers,
                strict=True,
            )
            upstream_ids.extend(g_layer_ids)
            dep_units.extend(g_producers)
        else:
            raise ValueError(f"Derived layer '{lid}' has unsupported derivation kind: '{kind}'.")

        deduped = list(dict.fromkeys(upstream_ids))
        if lid in deduped or unit in dep_units:
            raise ValueError(f"Cyclic reactive layer dependency detected involving layer '{lid}'.")
        upstream_by_layer[lid] = deduped
        for uid in deduped:
            if uid in derived_by_id:
                dep_units.append(("derivation", uid))
        unit_deps[unit] = list(dict.fromkeys(dep_units))

    def _reactive_depends_on_model_ge(start_unit: tuple[str, Any], min_model_idx: int) -> bool:
        """Return True if ``start_unit`` transitively depends on model >= ``min_model_idx``."""
        seen: set[tuple[str, Any]] = set()
        stack: list[tuple[str, Any]] = [start_unit]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            for dep in unit_deps.get(cur, ()):
                if dep[0] == "model" and int(dep[1]) >= min_model_idx:
                    return True
                if dep[0] == "derivation" and dep not in seen:
                    stack.append(dep)
        return False

    prev_ordinary_unit: tuple[str, Any] | None = None
    for ord_pos, item in enumerate(ordinary_list):
        m_idx = int(item["index"])
        m_unit: tuple[str, Any] = ("model", m_idx)
        unit_priority[m_unit] = (1, ord_pos)
        m_deps: list[tuple[str, Any]] = []
        if prev_ordinary_unit is not None:
            m_deps.append(prev_ordinary_unit)

        if item.get("is_graph") and isinstance(item.get("graph"), dict):
            g_layer_ids, g_producers = _collect_graph_input_refs(
                item["graph"],
                effective_params=item["model_params"],
                cli_overrides=cli_overrides,
                node_inputs=node_inputs,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                resolve_layer_ref=resolve_layer_ref,
                resolve_param_value=resolve_param_value,
                layer_id=str(item.get("model_key") or f"model-{m_idx}"),
                external_producers=external_producers,
                strict=False,
            )
            for uid in g_layer_ids:
                if uid in derived_by_id:
                    m_deps.append(("derivation", uid))
            for prod in g_producers:
                # Ordinary models only wait on earlier ordinary models or reactive derivations
                # that do not themselves depend on this or a later ordinary model.
                if prod[0] == "model":
                    if int(prod[1]) < m_idx:
                        m_deps.append(prod)
                elif prod[0] == "derivation" and not _reactive_depends_on_model_ge(prod, m_idx):
                    m_deps.append(prod)
        elif item.get("steps"):
            first_step = item["steps"][0]
            raw_step_params = (
                first_step.get("parameters")
                if isinstance(first_step.get("parameters"), dict)
                else {}
            )
            try:
                resolved_first = resolve_param_refs(raw_step_params, item["model_params"])
            except ValueError:
                resolved_first = raw_step_params
            layer_ref = resolved_first.get("layer")
            if isinstance(layer_ref, str) and layer_ref.strip():
                cleaned = layer_ref.strip()
                target = resolve_layer_ref(
                    cleaned, layers_by_id, layers_by_name, f"Model '{item.get('model_key')}'"
                )
                if target is not None and str(target["id"]) in derived_by_id:
                    m_deps.append(("derivation", str(target["id"])))
                elif cleaned in external_producers:
                    for prod in external_producers[cleaned]:
                        if prod[0] == "model":
                            if int(prod[1]) < m_idx:
                                m_deps.append(prod)
                        elif prod[0] == "derivation" and not _reactive_depends_on_model_ge(
                            prod, m_idx
                        ):
                            m_deps.append(prod)
            elif default_input_layer_id and default_input_layer_id in derived_by_id:
                m_deps.append(("derivation", default_input_layer_id))

        unit_deps[m_unit] = list(dict.fromkeys(m_deps))
        prev_ordinary_unit = m_unit

    # 3. Kahn topological sort over all units (tie-breaking: derivations first,
    #    then original declaration order within each kind).
    all_units = list(unit_priority)
    indegree: dict[tuple[str, Any], int] = {u: 0 for u in all_units}
    dependents: dict[tuple[str, Any], list[tuple[str, Any]]] = {u: [] for u in all_units}
    for u in all_units:
        for dep in unit_deps[u]:
            if dep in dependents:
                dependents[dep].append(u)
                indegree[u] += 1

    ready_heap: list[tuple[tuple[int, int], tuple[str, Any]]] = [
        (unit_priority[u], u) for u in all_units if indegree[u] == 0
    ]
    heapq.heapify(ready_heap)
    topo_units: list[tuple[str, Any]] = []
    while ready_heap:
        _prio, u = heapq.heappop(ready_heap)
        topo_units.append(u)
        for child in dependents[u]:
            indegree[child] -= 1
            if indegree[child] == 0:
                heapq.heappush(ready_heap, (unit_priority[child], child))

    if len(topo_units) != len(all_units):
        cycle_nodes = [
            str(u[1]) if u[0] == "derivation" else f"model:{u[1]}"
            for u in all_units
            if indegree[u] > 0
        ]
        raise ValueError(
            "Cyclic reactive layer dependency detected involving layer(s): "
            + ", ".join(cycle_nodes)
        )

    # 4. Track known property column schemas per layer so empty derivations
    #    still expose their columns to downstream SQL queries.
    known_columns_by_layer_id: dict[str, list[str]] = {}
    for layer in layers:
        l_id = str(layer.get("id") or "")
        if l_id:
            initial_feats = _get_layer_features(layer)
            if initial_feats:
                known_columns_by_layer_id[l_id] = _collect_feature_prop_cols(initial_feats)

    _ATTR_PRESERVING_TOOLS = frozenset(
        {
            "filter",
            "clip",
            "simplify",
            "buffer",
            "centroids",
            "centroid",
            "merge",
            "concat",
            "combine",
            "intersection",
        }
    )

    # 5. Execute each scheduled unit in topological order.
    step_summaries: list[Any] = []
    derivation_records: list[dict[str, Any]] = []
    last_features: list[dict[str, Any]] | None = None
    last_derived_lid: str | None = None

    for u_kind, u_id in topo_units:
        if u_kind == "model":
            if run_ordinary_model is not None:
                m_summaries = run_ordinary_model(ordinary_by_idx[int(u_id)])
                if m_summaries:
                    step_summaries.extend(m_summaries)
            continue

        lid = str(u_id)
        layer = derived_by_id[lid]
        derivation = layer["derivation"]
        kind = str(derivation["kind"]).strip()
        upstream_ids = upstream_by_layer[lid]

        if kind == "vector-tool":
            tool_id = str(derivation.get("toolId") or "").strip()
            if not tool_id:
                raise ValueError(f"Vector-tool derivation on layer '{lid}' is missing 'toolId'.")
            resolved_params, synthetic_overlay_features, cleared_aoi_keys = planned_vector_params[
                lid
            ]

            in_features: list[dict[str, Any]] = []
            primary_source_ids: list[str] = []
            if isinstance(resolved_params.get("layer"), str):
                src = resolve_layer_ref(
                    resolved_params["layer"], layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                )
                if src is None:
                    raise ValueError(
                        f"Derived layer '{lid}' references unknown layer "
                        f"'{resolved_params['layer']}'."
                    )
                primary_source_ids.append(str(src["id"]))
                in_features = list(_get_layer_features(src))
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
                        primary_source_ids.append(str(src["id"]))
                        in_features.extend(_get_layer_features(src))
            elif upstream_ids:
                src = layers_by_id[upstream_ids[0]]
                primary_source_ids.append(str(src["id"]))
                in_features = list(_get_layer_features(src))

            norm_tool = tool_id.lower().replace("-", "_")
            overlay_source_id: str | None = None
            overlay_feats_for_schema: list[dict[str, Any]] = []
            if norm_tool in ("clip", "intersection"):
                overlay_ref = resolved_params.get("overlay")
                if overlay_ref is None:
                    if "overlay" in cleared_aoi_keys:
                        out_features = copy.deepcopy(in_features) if norm_tool == "clip" else []
                    else:
                        raise ValueError(
                            f"Derived layer '{lid}' {norm_tool} derivation requires an "
                            "'overlay' layer or AOI binding."
                        )
                else:
                    if isinstance(overlay_ref, str) and overlay_ref in synthetic_overlay_features:
                        ov_feats = synthetic_overlay_features[overlay_ref]
                    elif isinstance(overlay_ref, str):
                        ov_layer = resolve_layer_ref(
                            overlay_ref, layers_by_id, layers_by_name, f"Derived layer '{lid}'"
                        )
                        if ov_layer is None:
                            raise ValueError(
                                f"Derived layer '{lid}' references unknown overlay layer "
                                f"'{overlay_ref}'."
                            )
                        overlay_source_id = str(ov_layer["id"])
                        ov_feats = _get_layer_features(ov_layer)
                    else:
                        raise ValueError(
                            f"Derived layer '{lid}' {norm_tool} 'overlay' must be a layer id "
                            "or AOI binding."
                        )
                    overlay_feats_for_schema = ov_feats
                    if norm_tool == "clip":
                        out_features = _clip_features(in_features, ov_feats)
                    else:
                        out_features = _intersect_features(in_features, ov_feats)
            else:
                out_features = execute_step(tool_id, in_features, resolved_params, allow_merge=True)

            # Propagate known column schema for attribute-preserving vector tools.
            # For intersection, always union source + mapped overlay schemas regardless
            # of match count so partially matched overlays never drop disjoint columns.
            out_cols = _collect_feature_prop_cols(out_features)
            if norm_tool == "intersection":
                inherited: list[str] = []
                seen_inh: set[str] = set()
                for sid in primary_source_ids:
                    for col in known_columns_by_layer_id.get(sid, ()):
                        if col.lower() not in seen_inh:
                            seen_inh.add(col.lower())
                            inherited.append(col)
                ov_cols = (
                    list(known_columns_by_layer_id.get(overlay_source_id, ()))
                    if overlay_source_id is not None
                    else _collect_feature_prop_cols(overlay_feats_for_schema)
                )
                ov_map = _build_intersection_overlay_key_map(inherited, ov_cols)
                for col in ov_cols:
                    mapped = ov_map[col]
                    if mapped.lower() not in seen_inh:
                        seen_inh.add(mapped.lower())
                        inherited.append(mapped)
                for col in out_cols:
                    if col.lower() not in seen_inh:
                        seen_inh.add(col.lower())
                        inherited.append(col)
                known_columns_by_layer_id[lid] = inherited
            elif not out_cols and norm_tool in _ATTR_PRESERVING_TOOLS:
                inherited = []
                seen_inh = set()
                for sid in primary_source_ids:
                    for col in known_columns_by_layer_id.get(sid, ()):
                        if col.lower() not in seen_inh:
                            seen_inh.add(col.lower())
                            inherited.append(col)
                if inherited:
                    known_columns_by_layer_id[lid] = inherited
            elif out_cols:
                known_columns_by_layer_id[lid] = out_cols

            in_count = len(in_features)
            summary_tool = f"derivation:{tool_id}"
            applied_derivation_params: dict[str, Any] | None = None

        elif kind == "sql-query":
            sql_prop_cols: list[str] = []
            in_count, out_features = _execute_sql_query_derivation(
                lid,
                derivation,
                all_layers=layers,
                effective_params=effective_params,
                app_params_by_id=app_params_by_id,
                prefer_duckdb=prefer_duckdb,
                planned_tables=planned_sql_tables[lid],
                known_columns_by_layer_id=known_columns_by_layer_id,
                out_prop_cols=sql_prop_cols,
            )
            if sql_prop_cols:
                known_columns_by_layer_id[lid] = sql_prop_cols
            summary_tool = "derivation:sql-query"
            applied_derivation_params = None

        else:  # model-graph
            _model_rec, graph, graph_params, model_declared = planned_model_graphs[lid]
            outputs_by_node_id: dict[str, list[dict[str, Any]]] = {}
            g_summaries, g_outputs = execute_model_graph(
                graph,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                effective_params=graph_params,
                cli_overrides=cli_overrides,
                node_inputs=node_inputs,
                consumed_inputs=consumed_inputs,
                declared_param_names=model_declared,
                is_project=True,
                default_features=[],
                base_dir=base_dir,
                outputs_by_node_id=outputs_by_node_id,
            )
            if per_model_parameters is not None:
                model_key = f"derivation:{lid}"
                per_model_parameters[model_key] = dict(graph_params)
            applied_derivation_params = dict(graph_params)
            # Register named graph outputs in memory so downstream models can
            # resolve them, preserving duplicate output names for ambiguity checks
            # without duplicating the derived layer's own entry.
            for out_idx, (out_name, out_feats) in enumerate(g_outputs):
                existing_entries = layers_by_name.get(out_name, [])
                if not any(entry.get("id") == lid for entry in existing_entries):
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
            out_cols = _collect_feature_prop_cols(out_features)
            if out_cols:
                known_columns_by_layer_id[lid] = out_cols
            in_count = g_summaries[0].input_count if g_summaries else 0
            summary_tool = f"derivation:model-graph:{derivation.get('modelId') or 'inline'}"

        layer["geojson"] = {"type": "FeatureCollection", "features": out_features}
        last_features = out_features
        last_derived_lid = lid
        step_summaries.append(
            step_summary_cls(
                step_id=f"derivation:{lid}",
                tool_id=summary_tool,
                input_count=in_count,
                output_count=len(out_features),
            )
        )
        record: dict[str, Any] = {
            "layer_id": lid,
            "kind": kind,
            "upstream_layer_ids": upstream_ids,
            "input_count": in_count,
            "output_count": len(out_features),
        }
        if applied_derivation_params is not None:
            record["parameters"] = applied_derivation_params
        derivation_records.append(record)

    # Warn if multiple independent leaf derived layers exist with no ordinary models,
    # since only one derived layer's features are echoed in RunReport.output_feature_count.
    if not ordinary_list and len(derived_layers) > 1:
        leaf_derived = [
            str(layer["id"])
            for layer in derived_layers
            if not any(
                child[0] == "derivation" for child in dependents[("derivation", str(layer["id"]))]
            )
        ]
        if len(leaf_derived) > 1:
            warnings.warn(
                f"Project has multiple independent derived layers ({', '.join(leaf_derived)}) "
                f"and no ordinary models; reporting features from '{last_derived_lid}' "
                "(all derived layers were updated in the saved project).",
                UserWarning,
                stacklevel=2,
            )

    return step_summaries, derivation_records, last_features
