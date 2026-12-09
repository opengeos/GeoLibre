"""Model Builder (``models``) and parameterized app controls (``appParameters``) builders.

Mirrors ``ProcessingModel`` / ``ProcessingModelGraph`` in
``packages/core/src/types/processing.ts`` + ``packages/core/src/project.ts``
and ``AppParameter`` in ``packages/core/src/reactive-dataflow.ts``.
"""

from __future__ import annotations

import copy
import math
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from .plugins import json_compatible

MODEL_NODE_KINDS: tuple[str, ...] = (
    "input",
    "tool",
    "output",
    "iterate-features",
    "iterate-rasters",
    "collect-results",
    "conditional-switch",
    "conditional-merge",
)

MODEL_TOOL_PROVIDERS: tuple[str, ...] = ("vector", "whitebox")

MAX_MODEL_BODY_DEPTH: int = 16

APP_PARAMETER_TYPES: tuple[str, ...] = (
    "number",
    "select",
    "boolean",
    "date-range",
    "aoi",
)

APP_PARAMETER_ID_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$")

_MODEL_UNSET: Any = object()


def _model_finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} must be a finite number")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{label} must be a finite number")
    return number


def _model_non_empty_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string")
    return value.strip()


# -- Model Builder ------------------------------------------------------------


def processing_model_step(
    tool_id: str,
    parameters: dict[str, Any] | None = None,
    *,
    step_id: str | None = None,
    input_param: str | None = None,
) -> dict[str, Any]:
    """Build one linear ``ProcessingModelStep`` record.

    Args:
        tool_id: Processing tool registry id (e.g. ``"buffer"``).
        parameters: Parameter values keyed by tool parameter id.
        step_id: Optional explicit step id; a UUID is generated when omitted.
        input_param: Optional input layer parameter name (defaults to
            ``"layer"`` in the runner).

    Returns:
        A canonical ``ProcessingModelStep`` dict.
    """
    clean_tool = _model_non_empty_str(tool_id, "tool_id")
    sid = _model_non_empty_str(step_id, "step_id") if step_id is not None else str(uuid.uuid4())
    if parameters is None:
        clean_params: dict[str, Any] = {}
    elif isinstance(parameters, dict):
        clean_params = copy.deepcopy(json_compatible(parameters, "step.parameters"))
    else:
        raise ValueError("step parameters must be a dict")
    step: dict[str, Any] = {
        "id": sid,
        "toolId": clean_tool,
        "parameters": clean_params,
    }
    if input_param is not None:
        step["inputParam"] = _model_non_empty_str(input_param, "input_param")
    return step


def model_graph_node(
    node_id: str,
    kind: str,
    *,
    x: float = 0,
    y: float = 0,
    layer_id: str | None = None,
    tool_id: str | None = None,
    provider: str | None = None,
    parameters: dict[str, Any] | None = None,
    name: str | None = None,
    body: dict[str, Any] | None = None,
    _depth: int = 0,
) -> dict[str, Any]:
    """Build one ``ModelGraphNode`` for a ``ProcessingModelGraph``.

    Args:
        node_id: Stable unique node id within the graph.
        kind: One of :data:`MODEL_NODE_KINDS`.
        x: Canvas X coordinate.
        y: Canvas Y coordinate.
        layer_id: Project layer id for ``"input"`` nodes.
        tool_id: Tool registry id for ``"tool"`` nodes.
        provider: Tool registry provider (``"vector"`` or ``"whitebox"``).
        parameters: Tool or control node parameters dict.
        name: Output layer name for ``"output"`` nodes.
        body: Optional nested body graph for iterator nodes (max depth 16).

    Returns:
        A canonical ``ModelGraphNode`` dict.
    """
    nid = _model_non_empty_str(node_id, "node_id")
    if kind not in MODEL_NODE_KINDS:
        raise ValueError(f"node kind must be one of {MODEL_NODE_KINDS}, got {kind!r}")
    node: dict[str, Any] = {
        "id": nid,
        "kind": kind,
        "x": _model_finite_number(x, "node.x"),
        "y": _model_finite_number(y, "node.y"),
    }
    if layer_id is not None:
        node["layerId"] = _model_non_empty_str(layer_id, "layer_id")
    if tool_id is not None:
        node["toolId"] = _model_non_empty_str(tool_id, "tool_id")
    if provider is not None:
        if provider not in MODEL_TOOL_PROVIDERS:
            raise ValueError(f"provider must be one of {MODEL_TOOL_PROVIDERS}, got {provider!r}")
        node["provider"] = provider
    if parameters is not None:
        if not isinstance(parameters, dict):
            raise ValueError("node parameters must be a dict")
        node["parameters"] = copy.deepcopy(json_compatible(parameters, "node.parameters"))
    if name is not None:
        node["name"] = _model_non_empty_str(name, "node.name")
    if body is not None:
        if _depth >= MAX_MODEL_BODY_DEPTH:
            raise ValueError(f"nested model body exceeds maximum depth of {MAX_MODEL_BODY_DEPTH}")
        if not isinstance(body, dict):
            raise ValueError("node body must be a graph object with nodes and edges")
        node["body"] = processing_model_graph(
            body.get("nodes"), body.get("edges"), _depth=_depth + 1
        )
    return node


def model_graph_edge(
    from_node: str,
    from_port: str,
    to_node: str,
    to_port: str,
    *,
    edge_id: str | None = None,
) -> dict[str, Any]:
    """Build one directed ``ModelGraphEdge`` connecting two node ports."""
    src = _model_non_empty_str(from_node, "from")
    dst = _model_non_empty_str(to_node, "to")
    if src == dst:
        raise ValueError(f"self-edge on node {src!r} is not allowed")
    src_port = _model_non_empty_str(from_port, "fromPort")
    dst_port = _model_non_empty_str(to_port, "toPort")
    eid = _model_non_empty_str(edge_id, "edge_id") if edge_id is not None else str(uuid.uuid4())
    return {
        "id": eid,
        "from": src,
        "fromPort": src_port,
        "to": dst,
        "toPort": dst_port,
    }


def processing_model_graph(
    nodes: Any,
    edges: Any = None,
    *,
    _depth: int = 0,
) -> dict[str, Any]:
    """Build and validate a ``ProcessingModelGraph`` with nodes and edges."""
    if not isinstance(nodes, (list, tuple)) or not nodes:
        raise ValueError("graph.nodes must be a non-empty list of node objects")
    normalized_nodes: list[dict[str, Any]] = []
    node_ids: set[str] = set()
    for idx, entry in enumerate(nodes):
        if not isinstance(entry, dict):
            raise ValueError(f"graph.nodes[{idx}] must be an object")
        layer_id = entry.get("layerId") if "layerId" in entry else entry.get("layer_id")
        tool_id = entry.get("toolId") if "toolId" in entry else entry.get("tool_id")
        node = model_graph_node(
            entry.get("id"),  # type: ignore[arg-type]
            entry.get("kind"),  # type: ignore[arg-type]
            x=entry.get("x", 0),
            y=entry.get("y", 0),
            layer_id=layer_id,
            tool_id=tool_id,
            provider=entry.get("provider"),
            parameters=entry.get("parameters"),
            name=entry.get("name"),
            body=entry.get("body"),
            _depth=_depth,
        )
        if node["id"] in node_ids:
            raise ValueError(f"duplicate graph node id: {node['id']!r}")
        node_ids.add(node["id"])
        normalized_nodes.append(node)

    normalized_edges: list[dict[str, Any]] = []
    edge_ids: set[str] = set()
    if edges is not None:
        if not isinstance(edges, (list, tuple)):
            raise ValueError("graph.edges must be a list of edge objects")
        for idx, entry in enumerate(edges):
            if not isinstance(entry, dict):
                raise ValueError(f"graph.edges[{idx}] must be an object")
            src = entry.get("from") if "from" in entry else entry.get("from_node")
            dst = entry.get("to") if "to" in entry else entry.get("to_node")
            src_port = entry.get("fromPort") if "fromPort" in entry else entry.get("from_port")
            dst_port = entry.get("toPort") if "toPort" in entry else entry.get("to_port")
            eid = entry.get("id") if "id" in entry else entry.get("edge_id")
            edge = model_graph_edge(
                src,  # type: ignore[arg-type]
                src_port,  # type: ignore[arg-type]
                dst,  # type: ignore[arg-type]
                dst_port,  # type: ignore[arg-type]
                edge_id=eid,
            )
            if edge["id"] in edge_ids:
                raise ValueError(f"duplicate graph edge id: {edge['id']!r}")
            if edge["from"] not in node_ids:
                raise ValueError(
                    f"graph edge {edge['id']!r} references unknown node {edge['from']!r}"
                )
            if edge["to"] not in node_ids:
                raise ValueError(
                    f"graph edge {edge['id']!r} references unknown node {edge['to']!r}"
                )
            edge_ids.add(edge["id"])
            normalized_edges.append(edge)

    return {"nodes": normalized_nodes, "edges": normalized_edges}


def processing_model(
    name: str,
    *,
    steps: list[dict[str, Any]] | None = None,
    graph: dict[str, Any] | None = None,
    model_id: str | None = None,
) -> dict[str, Any]:
    """Build a canonical ``ProcessingModel`` record for ``project["models"]``.

    Args:
        name: Human-readable model name.
        steps: Optional linear chain of :func:`processing_model_step` dicts.
        graph: Optional Model Builder DAG (:func:`processing_model_graph` dict).
        model_id: Optional explicit model id; a UUID is generated when omitted.

    Returns:
        A canonical ``ProcessingModel`` dict.

    Raises:
        ValueError: If neither non-empty ``steps`` nor a valid ``graph`` is given.
    """
    clean_name = _model_non_empty_str(name, "name")
    mid = _model_non_empty_str(model_id, "model_id") if model_id is not None else str(uuid.uuid4())

    normalized_steps: list[dict[str, Any]] = []
    if steps is not None:
        if not isinstance(steps, (list, tuple)):
            raise ValueError("steps must be a list of step objects")
        # Reserve every explicit step id first so auto-generated default ids
        # never collide with a caller-provided id on another step, while still
        # rejecting duplicate explicit ids.
        reserved_step_ids: set[str] = set()
        for idx, entry in enumerate(steps):
            if not isinstance(entry, dict):
                raise ValueError(f"steps[{idx}] must be an object")
            raw_sid = entry.get("id") if "id" in entry else entry.get("step_id")
            if raw_sid is not None:
                explicit_sid = _model_non_empty_str(raw_sid, "step_id")
                if explicit_sid in reserved_step_ids:
                    raise ValueError(f"duplicate step id: {explicit_sid!r}")
                reserved_step_ids.add(explicit_sid)
        next_step_num = 1
        for entry in steps:
            tool_id = entry.get("toolId") if "toolId" in entry else entry.get("tool_id")
            sid = entry.get("id") if "id" in entry else entry.get("step_id")
            if sid is None:
                while f"step-{next_step_num}" in reserved_step_ids:
                    next_step_num += 1
                sid = f"step-{next_step_num}"
                reserved_step_ids.add(sid)
                next_step_num += 1
            input_param = (
                entry.get("inputParam") if "inputParam" in entry else entry.get("input_param")
            )
            step = processing_model_step(
                tool_id,  # type: ignore[arg-type]
                entry.get("parameters"),
                step_id=sid,
                input_param=input_param,
            )
            normalized_steps.append(step)

    normalized_graph: dict[str, Any] | None = None
    if graph is not None:
        if not isinstance(graph, dict):
            raise ValueError("graph must be an object with nodes and edges")
        normalized_graph = processing_model_graph(graph.get("nodes"), graph.get("edges"))

    if not normalized_steps and normalized_graph is None:
        raise ValueError("a processing model requires at least one step or a graph")

    model: dict[str, Any] = {
        "id": mid,
        "name": clean_name,
        "steps": normalized_steps,
    }
    if normalized_graph is not None:
        model["graph"] = normalized_graph
    return model


# -- App Parameters -----------------------------------------------------------


def _validate_aoi_ring(ring: Any, label: str) -> list[list[float]]:
    if not isinstance(ring, (list, tuple)) or len(ring) < 4:
        raise ValueError(f"{label} must be a linear ring with at least 4 positions")
    out: list[list[float]] = []
    for idx, pos in enumerate(ring):
        if not isinstance(pos, (list, tuple)) or len(pos) < 2:
            raise ValueError(f"{label}[{idx}] must be a [lon, lat] position")
        coords: list[float] = []
        for coord_idx, num in enumerate(pos):
            coords.append(_model_finite_number(num, f"{label}[{idx}][{coord_idx}]"))
        out.append(coords)
    return out


def _normalize_aoi_geometry(value: Any, label: str) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a GeoJSON Polygon/MultiPolygon geometry or None")
    geom_type = value.get("type")
    coords = value.get("coordinates")
    if geom_type == "Polygon":
        if not isinstance(coords, (list, tuple)) or not coords:
            raise ValueError(f"{label}.coordinates must be a non-empty list of rings")
        return {
            "type": "Polygon",
            "coordinates": [
                _validate_aoi_ring(ring, f"{label}.coordinates[{i}]")
                for i, ring in enumerate(coords)
            ],
        }
    if geom_type == "MultiPolygon":
        if not isinstance(coords, (list, tuple)) or not coords:
            raise ValueError(f"{label}.coordinates must be a non-empty list of polygons")
        polys: list[list[list[list[float]]]] = []
        for p_idx, poly in enumerate(coords):
            if not isinstance(poly, (list, tuple)) or not poly:
                raise ValueError(f"{label}.coordinates[{p_idx}] must be a non-empty list of rings")
            polys.append(
                [
                    _validate_aoi_ring(ring, f"{label}.coordinates[{p_idx}][{r_idx}]")
                    for r_idx, ring in enumerate(poly)
                ]
            )
        return {"type": "MultiPolygon", "coordinates": polys}
    raise ValueError(
        f"{label} geometry type must be 'Polygon' or 'MultiPolygon', got {geom_type!r}"
    )


def _parse_date_pair(pair: Any, label: str) -> list[str]:
    if (
        not isinstance(pair, (list, tuple))
        or len(pair) != 2
        or not isinstance(pair[0], str)
        or not isinstance(pair[1], str)
        or not pair[0].strip()
        or not pair[1].strip()
    ):
        raise ValueError(f"{label} must be a [startDate, endDate] pair of non-empty strings")
    start, end = pair[0].strip(), pair[1].strip()

    def _to_timestamp(raw: str) -> float | None:
        normalized = raw.replace(" ", "T")
        if normalized.endswith(("Z", "z")):
            normalized = normalized[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(normalized)
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()

    ta = _to_timestamp(start)
    tb = _to_timestamp(end)
    if ta is not None and tb is not None:
        return [start, end] if ta <= tb else [end, start]
    return [start, end] if start <= end else [end, start]


def app_parameter(
    param_id: str,
    param_type: str,
    *,
    label: str | None = None,
    description: str | None = None,
    value: Any = _MODEL_UNSET,
    default_value: Any = _MODEL_UNSET,
    min_value: float | None = None,
    max_value: float | None = None,
    step: float | None = None,
    unit: str | None = None,
    options: list[Any] | None = None,
    min_date: str | None = None,
    max_date: str | None = None,
) -> dict[str, Any]:
    """Build one canonical ``AppParameter`` for ``project["appParameters"]``.

    Args:
        param_id: Stable parameter identifier matching
            ``^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$``.
        param_type: One of ``"number"``, ``"select"``, ``"boolean"``,
            ``"date-range"``, ``"aoi"``.
        label: Control label (defaults to ``param_id``).
        description: Optional helper caption.
        value: Active parameter value (defaults to ``default_value``).
        default_value: Reset/default value for the control.
        min_value: Minimum bound for ``"number"`` parameters (default ``0``).
        max_value: Maximum bound for ``"number"`` parameters (default ``min + 100``).
        step: Optional positive increment for ``"number"`` parameters.
        unit: Optional unit suffix (e.g. ``"km"``) for ``"number"`` parameters.
        options: Non-empty option list (strings or ``{"value", "label"?}``) for
            ``"select"`` parameters.
        min_date: Optional earliest ISO date for ``"date-range"`` parameters.
        max_date: Optional latest ISO date for ``"date-range"`` parameters.

    Returns:
        A canonical ``AppParameter`` dict matching ``@geolibre/core``.
    """
    if not isinstance(param_id, str) or not APP_PARAMETER_ID_RE.fullmatch(param_id):
        raise ValueError(f"param_id must match ^[a-zA-Z_][a-zA-Z0-9_-]{{0,63}}$, got {param_id!r}")
    if param_type not in APP_PARAMETER_TYPES:
        raise ValueError(f"param_type must be one of {APP_PARAMETER_TYPES}, got {param_type!r}")
    clean_label = _model_non_empty_str(label, "label") if label is not None else param_id
    base: dict[str, Any] = {"id": param_id, "label": clean_label, "type": param_type}
    if description is not None:
        clean_desc = _model_non_empty_str(description, "description")
        base["description"] = clean_desc

    # For non-AOI types, None is never a valid value, so treat None the same as
    # omitted (_MODEL_UNSET) for consistency between Python and MCP callers.
    # For AOI parameters, None explicitly means "no active AOI" (JSON null).
    if param_type != "aoi":
        if value is None:
            value = _MODEL_UNSET
        if default_value is None:
            default_value = _MODEL_UNSET

    if param_type == "number":
        lo = _model_finite_number(min_value, "min_value") if min_value is not None else 0.0
        hi = _model_finite_number(max_value, "max_value") if max_value is not None else lo + 100.0
        if hi < lo:
            raise ValueError(f"max_value ({hi}) must be >= min_value ({lo})")
        if default_value is not _MODEL_UNSET:
            dv = _model_finite_number(default_value, "default_value")
        elif value is not _MODEL_UNSET:
            dv = _model_finite_number(value, "value")
        else:
            dv = lo
        if not (lo <= dv <= hi):
            raise ValueError(f"default_value ({dv}) must lie within [{lo}, {hi}]")
        val = _model_finite_number(value, "value") if value is not _MODEL_UNSET else dv
        if not (lo <= val <= hi):
            raise ValueError(f"value ({val}) must lie within [{lo}, {hi}]")
        base["min"] = lo
        base["max"] = hi
        base["value"] = val
        base["defaultValue"] = dv
        if step is not None:
            step_f = _model_finite_number(step, "step")
            if step_f <= 0:
                raise ValueError("step must be > 0")
            base["step"] = step_f
        if unit is not None:
            base["unit"] = _model_non_empty_str(unit, "unit")
        return base

    if param_type == "select":
        if not isinstance(options, (list, tuple)) or not options:
            raise ValueError("select parameter requires a non-empty options list")
        normalized_opts: list[dict[str, Any]] = []
        seen_vals: set[str] = set()
        for idx, opt in enumerate(options):
            if isinstance(opt, str):
                if not opt:
                    raise ValueError(f"options[{idx}] must be a non-empty string")
                if opt in seen_vals:
                    raise ValueError(f"duplicate select option value: {opt!r}")
                seen_vals.add(opt)
                normalized_opts.append({"value": opt})
            elif isinstance(opt, dict):
                opt_val = opt.get("value")
                if not isinstance(opt_val, str) or not opt_val:
                    raise ValueError(f"options[{idx}].value must be a non-empty string")
                if opt_val in seen_vals:
                    raise ValueError(f"duplicate select option value: {opt_val!r}")
                seen_vals.add(opt_val)
                item: dict[str, Any] = {"value": opt_val}
                opt_label = opt.get("label")
                if opt_label is not None:
                    item["label"] = _model_non_empty_str(opt_label, f"options[{idx}].label")
                normalized_opts.append(item)
            else:
                raise ValueError(f"options[{idx}] must be a string or {{value, label?}} object")
        if default_value is not _MODEL_UNSET:
            dv_str = default_value
        elif value is not _MODEL_UNSET:
            dv_str = value
        else:
            dv_str = normalized_opts[0]["value"]
        if not isinstance(dv_str, str) or dv_str not in seen_vals:
            raise ValueError(f"default_value {dv_str!r} is not in options")
        val_str = value if value is not _MODEL_UNSET else dv_str
        if not isinstance(val_str, str) or val_str not in seen_vals:
            raise ValueError(f"value {val_str!r} is not in options")
        base["options"] = normalized_opts
        base["value"] = val_str
        base["defaultValue"] = dv_str
        return base

    if param_type == "boolean":
        if default_value is not _MODEL_UNSET:
            if not isinstance(default_value, bool):
                raise ValueError("default_value must be a boolean")
            dv_bool = default_value
        elif value is not _MODEL_UNSET:
            if not isinstance(value, bool):
                raise ValueError("value must be a boolean")
            dv_bool = value
        else:
            dv_bool = False
        if value is not _MODEL_UNSET:
            if not isinstance(value, bool):
                raise ValueError("value must be a boolean")
            val_bool = value
        else:
            val_bool = dv_bool
        base["value"] = val_bool
        base["defaultValue"] = dv_bool
        return base

    if param_type == "date-range":
        if default_value is not _MODEL_UNSET:
            dv_pair = _parse_date_pair(default_value, "default_value")
        elif value is not _MODEL_UNSET:
            dv_pair = _parse_date_pair(value, "value")
        else:
            raise ValueError("date-range parameter requires value or default_value")
        val_pair = _parse_date_pair(value, "value") if value is not _MODEL_UNSET else list(dv_pair)
        base["value"] = val_pair
        base["defaultValue"] = dv_pair
        if min_date is not None:
            base["minDate"] = _model_non_empty_str(min_date, "min_date")
        if max_date is not None:
            base["maxDate"] = _model_non_empty_str(max_date, "max_date")
        return base

    # param_type == "aoi"
    dv_aoi = (
        _normalize_aoi_geometry(default_value, "default_value")
        if default_value is not _MODEL_UNSET
        else (_normalize_aoi_geometry(value, "value") if value is not _MODEL_UNSET else None)
    )
    val_aoi = (
        _normalize_aoi_geometry(value, "value")
        if value is not _MODEL_UNSET
        else copy.deepcopy(dv_aoi)
    )
    base["value"] = val_aoi
    base["defaultValue"] = dv_aoi
    return base


def coerce_app_parameter(spec: dict[str, Any]) -> dict[str, Any]:
    """Normalize a camelCase or snake_case parameter dict via :func:`app_parameter`."""
    if not isinstance(spec, dict):
        raise ValueError("each app parameter must be an object")
    param_id = spec.get("id") if "id" in spec else spec.get("param_id")
    param_type = spec.get("type") if "type" in spec else spec.get("param_type")
    default_val = (
        spec["defaultValue"]
        if "defaultValue" in spec
        else (spec["default_value"] if "default_value" in spec else _MODEL_UNSET)
    )
    val = spec["value"] if "value" in spec else _MODEL_UNSET
    min_val = spec["min"] if "min" in spec else spec.get("min_value")
    max_val = spec["max"] if "max" in spec else spec.get("max_value")
    min_dt = spec["minDate"] if "minDate" in spec else spec.get("min_date")
    max_dt = spec["maxDate"] if "maxDate" in spec else spec.get("max_date")
    return app_parameter(
        param_id,  # type: ignore[arg-type]
        param_type,  # type: ignore[arg-type]
        label=spec.get("label"),
        description=spec.get("description"),
        value=val,
        default_value=default_val,
        min_value=min_val,
        max_value=max_val,
        step=spec.get("step"),
        unit=spec.get("unit"),
        options=spec.get("options"),
        min_date=min_dt,
        max_date=max_dt,
    )
