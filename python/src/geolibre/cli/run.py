"""Headless model and project workflow runner for the GeoLibre CLI."""

from __future__ import annotations

import copy
import json
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class StepRunSummary:
    """Summary of one executed processing step."""

    step_id: str
    tool_id: str
    input_count: int
    output_count: int


@dataclass
class RunReport:
    """Structured result from running a project or model headlessly."""

    input_path: str
    output_path: str | None
    steps_executed: list[StepRunSummary] = field(default_factory=list)
    applied_parameters: dict[str, Any] = field(default_factory=dict)
    output_feature_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def parse_param_overrides(pairs: list[str] | None) -> dict[str, Any]:
    """Parse ``KEY=VALUE`` CLI flags with automatic JSON scalar coercion."""
    result: dict[str, Any] = {}
    for pair in pairs or ():
        if "=" not in pair:
            raise ValueError(f"Invalid --param value '{pair}'; expected KEY=VALUE.")
        key, raw = pair.split("=", 1)
        key = key.strip()
        if not key:
            raise ValueError(f"Empty parameter key in '{pair}'.")
        try:
            result[key] = json.loads(raw)
        except json.JSONDecodeError:
            result[key] = raw
    return result


def _flatten_positions(coords: Any, out: list[tuple[float, float]]) -> None:
    if not isinstance(coords, list) or not coords:
        return
    if isinstance(coords[0], (int, float)):
        if len(coords) >= 2 and math.isfinite(coords[0]) and math.isfinite(coords[1]):
            out.append((float(coords[0]), float(coords[1])))
        return
    for item in coords:
        _flatten_positions(item, out)


def _feature_bbox(feature: dict[str, Any]) -> tuple[float, float, float, float] | None:
    geom = feature.get("geometry")
    if not isinstance(geom, dict):
        return None
    pts: list[tuple[float, float]] = []
    if geom.get("type") == "GeometryCollection":
        for child in geom.get("geometries") or ():
            if isinstance(child, dict):
                _flatten_positions(child.get("coordinates"), pts)
    else:
        _flatten_positions(geom.get("coordinates"), pts)
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def _feature_centroid(feature: dict[str, Any]) -> tuple[float, float] | None:
    geom = feature.get("geometry")
    if not isinstance(geom, dict):
        return None
    pts: list[tuple[float, float]] = []
    _flatten_positions(geom.get("coordinates"), pts)
    if not pts:
        return None
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def _buffer_point_polygon(
    lon: float, lat: float, radius_deg: float, segments: int = 16
) -> dict[str, Any]:
    ring: list[list[float]] = []
    cos_lat = max(0.15, math.cos(math.radians(lat)))
    for i in range(segments):
        angle = (2.0 * math.pi * i) / segments
        ring.append(
            [lon + (radius_deg / cos_lat) * math.cos(angle), lat + radius_deg * math.sin(angle)]
        )
    ring.append(ring[0])
    return {"type": "Polygon", "coordinates": [ring]}


def _execute_step(
    tool_id: str,
    features: list[dict[str, Any]],
    params: dict[str, Any],
) -> list[dict[str, Any]]:
    normalized = tool_id.strip().lower().replace("-", "_")

    if normalized in ("filter", "select_by_value"):
        field_name = str(params.get("field") or params.get("property") or "")
        op = str(params.get("operator") or "==").lower()
        target = params.get("value")
        out: list[dict[str, Any]] = []
        for feat in features:
            props = feat.get("properties") or {}
            val = props.get(field_name)
            keep = False
            if op in ("==", "eq", "="):
                keep = val == target
            elif op in ("!=", "ne"):
                keep = val != target
            elif (
                op in (">", "gt")
                and isinstance(val, (int, float))
                and isinstance(target, (int, float))
            ):
                keep = val > target
            elif (
                op in (">=", "gte")
                and isinstance(val, (int, float))
                and isinstance(target, (int, float))
            ):
                keep = val >= target
            elif (
                op in ("<", "lt")
                and isinstance(val, (int, float))
                and isinstance(target, (int, float))
            ):
                keep = val < target
            elif (
                op in ("<=", "lte")
                and isinstance(val, (int, float))
                and isinstance(target, (int, float))
            ):
                keep = val <= target
            elif op == "contains" and val is not None and target is not None:
                keep = str(target) in str(val)
            if keep:
                out.append(copy.deepcopy(feat))
        return out

    if normalized in ("centroids", "centroid"):
        out = []
        for feat in features:
            c = _feature_centroid(feat)
            if c is None:
                continue
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": {"type": "Point", "coordinates": [c[0], c[1]]},
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized in ("bounding_box", "bbox", "envelope"):
        out = []
        for feat in features:
            b = _feature_bbox(feat)
            if b is None:
                continue
            minx, miny, maxx, maxy = b
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]
                        ],
                    },
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized == "buffer":
        distance = float(params.get("distance", 1.0))
        units = str(params.get("units", "kilometers")).lower()
        km = distance / 1000.0 if units in ("m", "meter", "meters") else distance
        radius_deg = max(1e-5, km / 111.32)
        out = []
        for feat in features:
            c = _feature_centroid(feat)
            if c is None:
                continue
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": _buffer_point_polygon(c[0], c[1], radius_deg),
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized in ("dissolve", "aggregate"):
        group_field = params.get("field") or params.get("groupBy")
        buckets: dict[Any, list[dict[str, Any]]] = {}
        for feat in features:
            key = (feat.get("properties") or {}).get(group_field) if group_field else "__all__"
            buckets.setdefault(key, []).append(feat)
        out = []
        for key, group in buckets.items():
            xs: list[float] = []
            ys: list[float] = []
            for feat in group:
                b = _feature_bbox(feat)
                if b:
                    xs.extend((b[0], b[2]))
                    ys.extend((b[1], b[3]))
            if not xs:
                continue
            minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
            props: dict[str, Any] = {"feature_count": len(group)}
            if group_field:
                props[str(group_field)] = key
            out.append(
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]
                        ],
                    },
                    "properties": props,
                }
            )
        return out

    raise ValueError(f"Unsupported headless CLI tool: '{tool_id}'")


def _resolve_param_refs(
    step_params: dict[str, Any],
    overrides: dict[str, Any],
) -> dict[str, Any]:
    resolved: dict[str, Any] = {}
    for k, v in step_params.items():
        if isinstance(v, str) and v.startswith("$param:"):
            param_name = v[len("$param:") :]
            resolved[k] = overrides.get(param_name, v)
        else:
            resolved[k] = v
    return resolved


def run_workflow(
    target_path: Path,
    *,
    output_path: Path | None = None,
    params: dict[str, Any] | None = None,
) -> RunReport:
    """Execute a GeoLibre project or processing model headlessly.

    Applies optional parameter overrides (``$param:name`` bindings and top-level
    ``appParameters`` defaults), runs every model step in sequence, and writes
    the resulting GeoJSON or updated project JSON when ``output_path`` is set.
    """
    payload = json.loads(target_path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Target file must be a JSON object (project or model).")

    overrides = dict(params or {})

    # Merge project appParameters defaults before CLI overrides
    effective_params: dict[str, Any] = {}
    for param_def in payload.get("appParameters") or ():
        if isinstance(param_def, dict) and isinstance(param_def.get("id"), str):
            effective_params[param_def["id"]] = param_def.get(
                "value", param_def.get("defaultValue")
            )
    effective_params.update(overrides)

    # Determine whether this is a project (with layers + processingModels) or standalone model
    is_project = "layers" in payload and isinstance(payload["layers"], list)
    steps: list[dict[str, Any]] = []
    current_features: list[dict[str, Any]] = []

    if is_project:
        layers_by_id: dict[str, dict[str, Any]] = {}
        for layer in payload["layers"]:
            if isinstance(layer, dict) and isinstance(layer.get("id"), str):
                layers_by_id[layer["id"]] = layer
                if not current_features and isinstance(layer.get("geojson"), dict):
                    feats = layer["geojson"].get("features")
                    if isinstance(feats, list):
                        current_features = copy.deepcopy(feats)
        models = payload.get("processingModels") or payload.get("models") or []
        for model in models:
            if isinstance(model, dict) and isinstance(model.get("steps"), list):
                steps.extend(s for s in model["steps"] if isinstance(s, dict))
        # Update appParameters values in project snapshot
        for param_def in payload.get("appParameters") or ():
            if isinstance(param_def, dict) and param_def.get("id") in effective_params:
                param_def["value"] = effective_params[param_def["id"]]
    else:
        raw_input = payload.get("input") or payload.get("geojson")
        if isinstance(raw_input, dict) and isinstance(raw_input.get("features"), list):
            current_features = copy.deepcopy(raw_input["features"])
        elif isinstance(raw_input, str):
            in_path = Path(raw_input)
            if not in_path.is_absolute():
                in_path = target_path.parent / in_path
            loaded = json.loads(in_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("features"), list):
                current_features = loaded["features"]
        raw_steps = payload.get("steps") or []
        steps = [s for s in raw_steps if isinstance(s, dict)]

    summaries: list[StepRunSummary] = []
    for idx, step in enumerate(steps):
        step_id = str(step.get("id") or f"step-{idx + 1}")
        tool_id = str(step.get("toolId") or step.get("algorithm") or "")
        if not tool_id:
            raise ValueError(f"Step '{step_id}' is missing toolId.")
        step_params = _resolve_param_refs(
            step.get("parameters") if isinstance(step.get("parameters"), dict) else {},
            effective_params,
        )
        # Allow step to pick a specific named input layer from the project
        if is_project and isinstance(step_params.get("layer"), str):
            target_layer = layers_by_id.get(step_params["layer"])
            if target_layer and isinstance(target_layer.get("geojson"), dict):
                feats = target_layer["geojson"].get("features")
                if isinstance(feats, list):
                    current_features = copy.deepcopy(feats)
        in_count = len(current_features)
        current_features = _execute_step(tool_id, current_features, step_params)
        summaries.append(
            StepRunSummary(
                step_id=step_id,
                tool_id=tool_id,
                input_count=in_count,
                output_count=len(current_features),
            )
        )

    result_fc = {"type": "FeatureCollection", "features": current_features}
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        if output_path.name.endswith(".geolibre.json") and is_project:
            out_project = copy.deepcopy(payload)
            if summaries:
                out_project["layers"].append(
                    {
                        "id": "cli-run-output",
                        "name": "CLI Output",
                        "type": "geojson",
                        "visible": True,
                        "opacity": 1.0,
                        "geojson": result_fc,
                    }
                )
            output_path.write_text(json.dumps(out_project, indent=2), encoding="utf-8")
        else:
            output_path.write_text(json.dumps(result_fc, indent=2), encoding="utf-8")

    return RunReport(
        input_path=str(target_path),
        output_path=str(output_path) if output_path is not None else None,
        steps_executed=summaries,
        applied_parameters=effective_params,
        output_feature_count=len(current_features),
    )
