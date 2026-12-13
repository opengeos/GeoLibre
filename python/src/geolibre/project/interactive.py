"""Interactive v3.13 authoring builders: quickFilters, layer.derivation, and bivariate styles."""

from __future__ import annotations

import copy
import datetime
import json
import math
import re
import uuid
from typing import Any

from .popups import normalize_hex_color

# -- Quick filters (packages/core/src/types/layer.ts & quick-filters.ts) ------

QUICK_FILTER_KINDS: frozenset[str] = frozenset({"categorical", "range", "date", "text"})
QUICK_FILTER_TEXT_OPERATORS: frozenset[str] = frozenset({"contains", "startsWith", "equals"})
QUICK_FILTER_DATE_KINDS: frozenset[str] = frozenset({"iso", "epochMs", "epochS"})

_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _validate_iso_day(value: Any, name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"{name} must be a YYYY-MM-DD date string or None")
    trimmed = value.strip()
    if not _ISO_DAY_RE.match(trimmed):
        raise ValueError(f"{name} must be a YYYY-MM-DD calendar date, got {value!r}")
    try:
        parsed = datetime.date.fromisoformat(trimmed)
    except ValueError as exc:
        raise ValueError(f"{name} is not a valid calendar date: {value!r}") from exc
    if parsed.isoformat() != trimmed:
        raise ValueError(f"{name} is not a valid calendar date: {value!r}")
    return trimmed


def _finite_bound(value: Any, name: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number or None, got {value!r}")
    try:
        num = float(value)
    except OverflowError as exc:
        raise ValueError(f"{name} must be a finite number, got {value!r}") from exc
    if not math.isfinite(num):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    return num


def quick_filter(
    field: str,
    kind: str,
    *,
    filter_id: str | None = None,
    enabled: bool | None = None,
    values: list[Any] | None = None,
    include_blank: bool | None = None,
    min_value: float | None = None,
    max_value: float | None = None,
    start: str | None = None,
    end: str | None = None,
    date_kind: str | None = None,
    operator: str | None = None,
    text: str | None = None,
) -> dict[str, Any]:
    """Build a validated ``LayerQuickFilter`` record matching ``@geolibre/core``."""
    if not isinstance(field, str) or not field.strip():
        raise ValueError("field must be a non-empty string")
    if not isinstance(kind, str) or kind not in QUICK_FILTER_KINDS:
        raise ValueError(f"kind must be one of {sorted(QUICK_FILTER_KINDS)}, got {kind!r}")
    if filter_id is not None:
        if not isinstance(filter_id, str) or not filter_id.strip():
            raise ValueError("filter_id must be a non-empty string when provided")
        resolved_id = filter_id.strip()
    else:
        resolved_id = str(uuid.uuid4())
    if enabled is not None and not isinstance(enabled, bool):
        raise ValueError("enabled must be a boolean when provided")

    record: dict[str, Any] = {
        "id": resolved_id,
        "field": field,
        "kind": kind,
    }
    if enabled is not None:
        record["enabled"] = enabled

    kind_args: dict[str, tuple[str, Any]] = {
        "values": ("categorical", values),
        "include_blank": ("categorical", include_blank),
        "min_value": ("range", min_value),
        "max_value": ("range", max_value),
        "start": ("date", start),
        "end": ("date", end),
        "date_kind": ("date", date_kind),
        "operator": ("text", operator),
        "text": ("text", text),
    }
    for arg_name, (expected_kind, arg_val) in kind_args.items():
        if arg_val is not None and expected_kind != kind:
            raise ValueError(
                f"{arg_name} only applies to {expected_kind!r} quick filters, got kind={kind!r}"
            )

    if kind == "categorical":
        if values is not None:
            if not isinstance(values, (list, tuple)):
                raise ValueError("values must be a list of string, number, or boolean values")
            cleaned_values: list[str | int | float | bool] = []
            for item in values:
                if isinstance(item, bool):
                    cleaned_values.append(item)
                elif isinstance(item, (int, float)):
                    try:
                        num = float(item)
                    except OverflowError as exc:
                        raise ValueError(
                            "categorical values must not contain non-finite numbers"
                        ) from exc
                    if not math.isfinite(num):
                        raise ValueError("categorical values must not contain non-finite numbers")
                    cleaned_values.append(item)
                elif isinstance(item, str):
                    cleaned_values.append(item)
                else:
                    raise ValueError(
                        "categorical values must be strings, finite numbers, or booleans"
                    )
            record["values"] = cleaned_values
        if include_blank is not None:
            if not isinstance(include_blank, bool):
                raise ValueError("include_blank must be a boolean")
            record["includeBlank"] = include_blank
    elif kind == "range":
        lo = _finite_bound(min_value, "min_value")
        hi = _finite_bound(max_value, "max_value")
        if lo is not None:
            record["min"] = lo
        if hi is not None:
            record["max"] = hi
    elif kind == "date":
        s = _validate_iso_day(start, "start")
        e = _validate_iso_day(end, "end")
        if s is not None:
            record["start"] = s
        if e is not None:
            record["end"] = e
        if date_kind is not None:
            if not isinstance(date_kind, str) or date_kind not in QUICK_FILTER_DATE_KINDS:
                raise ValueError(
                    f"date_kind must be one of {sorted(QUICK_FILTER_DATE_KINDS)}, got {date_kind!r}"
                )
            record["dateKind"] = date_kind
    elif kind == "text":
        if operator is not None:
            if not isinstance(operator, str) or operator not in QUICK_FILTER_TEXT_OPERATORS:
                raise ValueError(
                    f"operator must be one of {sorted(QUICK_FILTER_TEXT_OPERATORS)}, "
                    f"got {operator!r}"
                )
            record["operator"] = operator
        if text is not None:
            if not isinstance(text, str):
                raise ValueError("text must be a string")
            record["text"] = text

    return record


def coerce_quick_filter(spec: dict[str, Any]) -> dict[str, Any]:
    """Validate and normalize a ``LayerQuickFilter`` dict (camelCase or snake_case).

    Ignores inactive fields left over from other filter kinds (for example,
    ``values: []`` or ``text: ""`` written by the desktop UI when switching a
    filter's kind) while still validating all active fields for the chosen kind.
    """
    if not isinstance(spec, dict):
        raise ValueError("each quick filter entry must be an object")
    kind = spec.get("kind", "")
    filter_id = spec.get("id") if "id" in spec else spec.get("filter_id")
    include_blank = (
        spec.get("includeBlank") if "includeBlank" in spec else spec.get("include_blank")
    )
    min_value = spec.get("min") if "min" in spec else spec.get("min_value")
    max_value = spec.get("max") if "max" in spec else spec.get("max_value")
    date_kind = spec.get("dateKind") if "dateKind" in spec else spec.get("date_kind")
    return quick_filter(
        spec.get("field", ""),
        kind,
        filter_id=filter_id,
        enabled=spec.get("enabled"),
        values=spec.get("values") if kind == "categorical" else None,
        include_blank=include_blank if kind == "categorical" else None,
        min_value=min_value if kind == "range" else None,
        max_value=max_value if kind == "range" else None,
        start=spec.get("start") if kind == "date" else None,
        end=spec.get("end") if kind == "date" else None,
        date_kind=date_kind if kind == "date" else None,
        operator=spec.get("operator") if kind == "text" else None,
        text=spec.get("text") if kind == "text" else None,
    )


# -- Layer derivation (packages/core/src/reactive-dataflow.ts) ----------------

LAYER_DERIVATION_KINDS: frozenset[str] = frozenset({"vector-tool", "sql-query", "model-graph"})
VECTOR_TOOL_LAYER_PARAM_KEYS: frozenset[str] = frozenset(
    {
        "layer",
        "layers",
        "overlay",
        "routes",
        "network",
        "turnTable",
        "stops",
        "incidents",
        "facilities",
        "origins",
        "destinations",
    }
)


def _normalize_string_mapping(raw: Any, name: str) -> dict[str, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError(f"{name} must be a mapping of string keys to string values")
    out: dict[str, str] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not k.strip() or not isinstance(v, str) or not v.strip():
            raise ValueError(f"{name} entries must have non-empty string keys and values")
        out[k.strip()] = v.strip()
    return out or None


def _normalize_string_list(raw: Any, name: str) -> list[str] | None:
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)):
        raise ValueError(f"{name} must be a list of strings")
    seen: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            raise ValueError(f"{name} items must be non-empty strings")
        cleaned = item.strip()
        if cleaned not in seen:
            seen.append(cleaned)
    return seen or None


def layer_derivation(
    kind: str,
    *,
    tool_id: str | None = None,
    parameters: dict[str, Any] | None = None,
    parameter_bindings: dict[str, str] | None = None,
    sql: str | None = None,
    engine: str = "duckdb",
    upstream_layer_ids: list[str] | None = None,
    parameter_ids: list[str] | None = None,
    model_id: str | None = None,
    output_node_id: str | None = None,
    auto_update: bool = True,
) -> dict[str, Any]:
    """Build a validated ``LayerDerivation`` record matching ``@geolibre/core``."""
    if not isinstance(kind, str) or kind not in LAYER_DERIVATION_KINDS:
        raise ValueError(
            f"derivation kind must be one of {sorted(LAYER_DERIVATION_KINDS)}, got {kind!r}"
        )
    if not isinstance(auto_update, bool):
        raise ValueError("auto_update must be a boolean")

    if kind == "vector-tool":
        if not isinstance(tool_id, str) or not tool_id.strip():
            raise ValueError("vector-tool derivation requires a non-empty tool_id")
        if parameters is not None and not isinstance(parameters, dict):
            raise ValueError("parameters must be an object")
        bindings = _normalize_string_mapping(parameter_bindings, "parameter_bindings")
        record: dict[str, Any] = {
            "kind": "vector-tool",
            "toolId": tool_id.strip(),
            "parameters": copy.deepcopy(parameters) if parameters is not None else {},
            "autoUpdate": auto_update,
        }
        if bindings:
            record["parameterBindings"] = bindings
        return record

    if kind == "sql-query":
        if engine != "duckdb":
            raise ValueError(f"sql-query derivation engine must be 'duckdb', got {engine!r}")
        if not isinstance(sql, str) or not sql.strip():
            raise ValueError("sql-query derivation requires a non-empty sql string")
        upstreams = _normalize_string_list(upstream_layer_ids, "upstream_layer_ids")
        param_ids = _normalize_string_list(parameter_ids, "parameter_ids")
        record = {
            "kind": "sql-query",
            "engine": "duckdb",
            "sql": sql,
            "autoUpdate": auto_update,
        }
        if upstreams:
            record["upstreamLayerIds"] = upstreams
        if param_ids:
            record["parameterIds"] = param_ids
        return record

    # kind == "model-graph"
    if not isinstance(model_id, str) or not model_id.strip():
        raise ValueError("model-graph derivation requires a non-empty model_id")
    if not isinstance(output_node_id, str) or not output_node_id.strip():
        raise ValueError("model-graph derivation requires a non-empty output_node_id")
    bindings = _normalize_string_mapping(parameter_bindings, "parameter_bindings")
    record = {
        "kind": "model-graph",
        "modelId": model_id.strip(),
        "outputNodeId": output_node_id.strip(),
        "autoUpdate": auto_update,
    }
    if bindings:
        record["parameterBindings"] = bindings
    return record


# -- Bivariate choropleth styles (packages/core/src/bivariate-cartography.ts) -

BIVARIATE_GRID_SIZES: frozenset[int] = frozenset({3, 4})
BIVARIATE_METHODS: frozenset[str] = frozenset({"quantile", "equal-interval"})

BIVARIATE_PALETTES_3X3: dict[str, tuple[tuple[str, str, str], ...]] = {
    "stevens-pink-blue": (
        ("#e8e8e8", "#ace4e4", "#5ac8c8"),
        ("#dfb0d6", "#a5add3", "#5698b9"),
        ("#be64ac", "#8c62aa", "#3b4994"),
    ),
    "joshua-purple-teal": (
        ("#f3f3f3", "#b4d3e1", "#509dc2"),
        ("#f3e6b3", "#b3b3b3", "#376387"),
        ("#f3b300", "#b36600", "#000000"),
    ),
    "brown-blue": (
        ("#e8e8e8", "#b5c0da", "#6c83b5"),
        ("#b8d6be", "#90b2b3", "#567994"),
        ("#73ae80", "#5a9178", "#2a5a5b"),
    ),
    "viridian-gold": (
        ("#f2f2f2", "#c8e0c5", "#4c9b6b"),
        ("#f0d599", "#b3b689", "#3b7660"),
        ("#e09f3e", "#9e6b2e", "#264653"),
    ),
}

BIVARIATE_PALETTE_4X4: tuple[tuple[str, str, str, str], ...] = (
    ("#e8e8e8", "#c8e4e6", "#87c9d2", "#3ca2b8"),
    ("#e3c4dc", "#bcc0d8", "#7da3c4", "#367ca9"),
    ("#d28bc4", "#a985be", "#6d6da8", "#2f538f"),
    ("#ad4e9f", "#8a4696", "#583482", "#242264"),
)

BIVARIATE_PALETTE_IDS: frozenset[str] = frozenset(BIVARIATE_PALETTES_3X3)


def _to_strict_finite(raw: Any) -> float | None:
    """Mirror ``toStrictFinite`` in ``packages/core/src/bivariate-cartography.ts``."""
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, (int, float)):
        try:
            num = float(raw)
        except OverflowError:
            return None
        return num if math.isfinite(num) else None
    if isinstance(raw, str):
        trimmed = raw.strip()
        if not trimmed or "_" in trimmed or not trimmed.isascii():
            return None
        lowered = trimmed.lower()
        if lowered.startswith(("0x", "0b", "0o")):
            digits = lowered[2:]
            if not digits or digits[0] in "+- \t\n\r\f\v":
                return None
            base = {"0x": 16, "0b": 2, "0o": 8}[lowered[:2]]
            try:
                num = float(int(digits, base))
            except (ValueError, OverflowError):
                return None
            return num if math.isfinite(num) else None
        try:
            num = float(trimmed)
        except ValueError:
            return None
        return num if math.isfinite(num) else None
    return None


def _lerp_finite(a: float, b: float, frac: float) -> float:
    """Linearly interpolate between ``a`` and ``b`` without intermediate overflow."""
    diff = b - a
    if math.isfinite(diff):
        return a + diff * frac
    return a * (1.0 - frac) + b * frac


def _compute_bivariate_breaks(values: list[float], bins: int, method: str) -> list[float]:
    """Mirror ``computeAxisBreaks`` in ``packages/core/src/bivariate-cartography.ts``."""
    if not values:
        return [(i + 1) / bins for i in range(bins - 1)]
    ordered = sorted(values)
    lo_val = ordered[0]
    hi_val = ordered[-1]
    if lo_val == hi_val:
        return [lo_val for _ in range(bins - 1)]
    if method == "equal-interval":
        return [_lerp_finite(lo_val, hi_val, i / bins) for i in range(1, bins)]
    breaks: list[float] = []
    for i in range(1, bins):
        pos = (i / bins) * (len(ordered) - 1)
        lo = math.floor(pos)
        hi = min(len(ordered) - 1, math.ceil(pos))
        frac = pos - lo
        breaks.append(_lerp_finite(ordered[lo], ordered[hi], frac))
    return breaks


def build_bivariate_style(
    features: list[dict[str, Any]],
    x_field: str,
    y_field: str,
    *,
    grid_size: int = 3,
    method: str = "quantile",
    palette: str = "stevens-pink-blue",
    x_label: str | None = None,
    y_label: str | None = None,
    missing_color: str = "#cbd5e1",
) -> dict[str, Any]:
    """Classify features into a 3x3 or 4x4 bivariate choropleth style fragment.

    Mirrors ``classifyBivariateFeatures`` in
    ``packages/core/src/bivariate-cartography.ts``, returning both the MapLibre
    ``expression`` style fragment (ready for ``apply_style``) and the structured
    bivariate specification + breaks + color matrix.
    """
    if not isinstance(x_field, str) or not x_field.strip():
        raise ValueError("x_field must be a non-empty string")
    if not isinstance(y_field, str) or not y_field.strip():
        raise ValueError("y_field must be a non-empty string")
    if (
        isinstance(grid_size, bool)
        or not isinstance(grid_size, int)
        or grid_size not in BIVARIATE_GRID_SIZES
    ):
        raise ValueError(f"grid_size must be 3 or 4, got {grid_size!r}")
    if not isinstance(method, str) or method not in BIVARIATE_METHODS:
        raise ValueError(f"method must be one of {sorted(BIVARIATE_METHODS)}, got {method!r}")
    if not isinstance(palette, str) or palette not in BIVARIATE_PALETTE_IDS:
        raise ValueError(f"palette must be one of {sorted(BIVARIATE_PALETTE_IDS)}, got {palette!r}")
    norm_missing = normalize_hex_color(missing_color) if isinstance(missing_color, str) else None
    if norm_missing is None:
        raise ValueError(f"missing_color must be a hex color like '#cbd5e1', got {missing_color!r}")

    xf = x_field
    yf = y_field
    x_values: list[float] = []
    y_values: list[float] = []
    for feat in features:
        if not isinstance(feat, dict):
            continue
        props = feat.get("properties")
        if not isinstance(props, dict):
            continue
        xv = _to_strict_finite(props.get(xf))
        yv = _to_strict_finite(props.get(yf))
        if xv is not None:
            x_values.append(xv)
        if yv is not None:
            y_values.append(yv)

    if not x_values:
        raise ValueError(f"Column {xf!r} must contain at least one finite numeric value")
    if not y_values:
        raise ValueError(f"Column {yf!r} must contain at least one finite numeric value")

    matrix: tuple[tuple[str, ...], ...] = (
        BIVARIATE_PALETTE_4X4 if grid_size == 4 else BIVARIATE_PALETTES_3X3[palette]
    )
    x_breaks = _compute_bivariate_breaks(x_values, grid_size, method)
    y_breaks = _compute_bivariate_breaks(y_values, grid_size, method)

    raw_x: list[Any] = ["get", xf]
    raw_y: list[Any] = ["get", yf]

    def _has_digit_expr(raw: list[Any]) -> list[Any]:
        return ["any", *(["in", str(d), raw] for d in range(10))]

    x_valid: list[Any] = [
        "any",
        ["all", ["==", ["typeof", raw_x], "number"], ["==", ["-", raw_x, raw_x], 0]],
        [
            "all",
            ["==", ["typeof", raw_x], "string"],
            _has_digit_expr(raw_x),
            ["==", ["to-number", raw_x, 0], ["to-number", raw_x, 1]],
            ["==", ["-", ["to-number", raw_x, 0], ["to-number", raw_x, 0]], 0],
        ],
    ]
    y_valid: list[Any] = [
        "any",
        ["all", ["==", ["typeof", raw_y], "number"], ["==", ["-", raw_y, raw_y], 0]],
        [
            "all",
            ["==", ["typeof", raw_y], "string"],
            _has_digit_expr(raw_y),
            ["==", ["to-number", raw_y, 0], ["to-number", raw_y, 1]],
            ["==", ["-", ["to-number", raw_y, 0], ["to-number", raw_y, 0]], 0],
        ],
    ]
    x_expr: list[Any] = ["to-number", raw_x, 0]
    y_expr: list[Any] = ["to-number", raw_y, 0]
    has_both: list[Any] = ["all", ["has", xf], ["has", yf], x_valid, y_valid]

    cases: list[Any] = ["case"]
    for r in range(grid_size):
        for c in range(grid_size):
            conds: list[Any] = [has_both]
            if c > 0:
                conds.append([">", x_expr, x_breaks[c - 1]])
            if c < grid_size - 1:
                conds.append(["<=", x_expr, x_breaks[c]])
            if r > 0:
                conds.append([">", y_expr, y_breaks[r - 1]])
            if r < grid_size - 1:
                conds.append(["<=", y_expr, y_breaks[r]])
            cases.append(["all", *conds])
            cases.append(matrix[r][c])
    cases.append(norm_missing)

    bivariate_meta: dict[str, Any] = {
        "xField": xf,
        "yField": yf,
        "gridSize": grid_size,
        "method": method,
        "palette": palette,
        "missingColor": norm_missing,
        "xBreaks": x_breaks,
        "yBreaks": y_breaks,
        "matrix": [list(row) for row in matrix],
    }
    if isinstance(x_label, str) and x_label.strip():
        bivariate_meta["xLabel"] = x_label.strip()
    if isinstance(y_label, str) and y_label.strip():
        bivariate_meta["yLabel"] = y_label.strip()

    return {
        "style": {
            "vectorStyleMode": "expression",
            "vectorStyleExpression": json.dumps(cases),
        },
        "bivariate": bivariate_meta,
        "colorExpression": cases,
    }
