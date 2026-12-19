"""Project validation for the headless GeoLibre CLI."""

from __future__ import annotations

import json
import math
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from ..authoring import MAX_PROJECT_BYTES
from ..project import LAYER_TYPES, VECTOR_TOOL_LAYER_PARAM_KEYS

_KNOWN_LAYER_TYPES = frozenset(LAYER_TYPES)
_VECTOR_TOOL_LAYER_PARAM_KEYS = VECTOR_TOOL_LAYER_PARAM_KEYS

_SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Stripe live key", re.compile(r"sk_live_[A-Za-z0-9]{16,}")),
    ("GitHub token", re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}")),
    ("AWS access key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("Bearer token", re.compile(r"Bearer\s+[A-Za-z0-9._\-]{20,}")),
    ("Private key block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
)

_KNOWN_GEOMETRY_TYPES = frozenset(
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


@dataclass
class ValidationIssue:
    """Single validation diagnostic emitted for a project."""

    severity: str
    code: str
    message: str
    layer_id: str | None = None


@dataclass
class ValidationReport:
    """Structured result from validating a GeoLibre project."""

    path: str
    passed: bool
    layer_count: int
    feature_count: int
    errors: list[ValidationIssue] = field(default_factory=list)
    warnings: list[ValidationIssue] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def _is_finite_number(val: Any) -> bool:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return False
    try:
        return math.isfinite(val)
    except OverflowError:
        return False


def _is_position(coords: Any) -> bool:
    return (
        isinstance(coords, list)
        and len(coords) >= 2
        and not any(isinstance(value, list) for value in coords)
    )


def _is_line(coords: Any) -> bool:
    return isinstance(coords, list) and len(coords) >= 2 and all(map(_is_position, coords))


def _is_ring(coords: Any) -> bool:
    return isinstance(coords, list) and len(coords) >= 4 and all(map(_is_position, coords))


def _is_polygon(coords: Any) -> bool:
    return isinstance(coords, list) and bool(coords) and all(map(_is_ring, coords))


def _has_valid_coordinate_structure(gtype: str, coords: Any) -> bool:
    if gtype == "Point":
        return _is_position(coords)
    if gtype == "MultiPoint":
        return isinstance(coords, list) and bool(coords) and all(map(_is_position, coords))
    if gtype == "LineString":
        return _is_line(coords)
    if gtype == "MultiLineString":
        return isinstance(coords, list) and bool(coords) and all(map(_is_line, coords))
    if gtype == "Polygon":
        return _is_polygon(coords)
    if gtype == "MultiPolygon":
        return isinstance(coords, list) and bool(coords) and all(map(_is_polygon, coords))
    return False


def _walk_coordinates(coords: Any, stats: dict[str, Any]) -> None:
    if not isinstance(coords, list) or not coords:
        stats["invalid_coords"] += 1
        return
    if not isinstance(coords[0], list):
        if len(coords) < 2:
            stats["invalid_coords"] += 1
            return
        x, y = coords[0], coords[1]
        if _is_finite_number(x) and _is_finite_number(y):
            if abs(x) > 180 or abs(y) > 90:
                stats["out_of_wgs84"] = True
            # Nested arrays in trailing slots are reported as invalid geometries
            # by _has_valid_coordinate_structure, so only scalars are checked here.
            if any(
                not isinstance(value, list) and not _is_finite_number(value) for value in coords[2:]
            ):
                stats["invalid_coords"] += 1
        else:
            stats["invalid_coords"] += 1
        return
    for item in coords:
        _walk_coordinates(item, stats)


def _inspect_geometry(geom: Any, stats: dict[str, Any]) -> None:
    if not isinstance(geom, dict):
        stats["null_geoms"] += 1
        return
    gtype = geom.get("type")
    if gtype not in _KNOWN_GEOMETRY_TYPES:
        stats["invalid_geoms"] += 1
        return
    if gtype == "GeometryCollection":
        children = geom.get("geometries")
        if not isinstance(children, list):
            stats["invalid_geoms"] += 1
            return
        for child in children:
            if not isinstance(child, dict):
                stats["invalid_geoms"] += 1
                continue
            _inspect_geometry(child, stats)
        return
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or len(coords) == 0:
        stats["invalid_geoms"] += 1
        return
    if not _has_valid_coordinate_structure(gtype, coords):
        stats["invalid_geoms"] += 1
    _walk_coordinates(coords, stats)


def _detect_dag_cycles(edges: dict[str, list[str]]) -> list[list[str]]:
    visited: set[str] = set()
    in_stack: set[str] = set()
    path: list[str] = []
    cycles: list[list[str]] = []

    for start in edges:
        if start in visited:
            continue
        visited.add(start)
        in_stack.add(start)
        path.append(start)
        frames: list[tuple[str, int]] = [(start, 0)]

        while frames:
            node, idx = frames[-1]
            neighbors = edges.get(node, ())
            if idx < len(neighbors):
                frames[-1] = (node, idx + 1)
                nxt = neighbors[idx]
                if nxt not in visited:
                    visited.add(nxt)
                    in_stack.add(nxt)
                    path.append(nxt)
                    frames.append((nxt, 0))
                elif nxt in in_stack:
                    cycle_start = path.index(nxt)
                    cycles.append(path[cycle_start:] + [nxt])
            else:
                frames.pop()
                path.pop()
                in_stack.remove(node)
    return cycles


def _scan_secrets(value: Any, findings: list[str], path: str = "") -> None:
    if isinstance(value, str):
        for label, pattern in _SECRET_PATTERNS:
            if pattern.search(value):
                findings.append(f"{label} detected at {path or 'project'}")
    elif isinstance(value, dict):
        for k, v in value.items():
            _scan_secrets(v, findings, f"{path}.{k}" if path else str(k))
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            _scan_secrets(item, findings, f"{path}[{idx}]")


def _scan_credential_fields(data: dict[str, Any], findings: list[str]) -> None:
    """Inspect only credential-bearing project fields without flagging benign settings."""
    from ..project.credentials import (
        _LAYER_CREDENTIAL_FIELDS,
        _redact_config,
        _redact_layer_config_field,
        _redact_url,
        redact_app_parameter,
        redact_model,
    )

    basemap = data.get("basemapStyleUrl")
    if isinstance(basemap, str) and _redact_url(basemap) != basemap:
        findings.append("Credential parameter detected in basemapStyleUrl.")

    prefs = data.get("preferences")
    if isinstance(prefs, dict):
        env_vars = prefs.get("environmentVariables")
        if isinstance(env_vars, list) and any(
            not isinstance(v, dict) or v.get("secret") is not False for v in env_vars
        ):
            findings.append("Secret environment variable detected in preferences.")
        geocoding = prefs.get("geocoding")
        if isinstance(geocoding, dict):
            api_keys = geocoding.get("apiKeys")
            if isinstance(api_keys, dict) and any(api_keys.values()):
                findings.append("Geocoding API key detected in preferences.geocoding.apiKeys.")
            for field_name in ("forwardEndpoint", "reverseEndpoint"):
                endpoint = geocoding.get(field_name)
                if isinstance(endpoint, str) and _redact_url(endpoint) != endpoint:
                    findings.append(
                        f"Credential parameter detected in preferences.geocoding.{field_name}."
                    )
            locators = geocoding.get("locators")
            if locators is not None and _redact_config(locators) != locators:
                findings.append("Credential detected in preferences.geocoding.locators.")
        map_prefs = prefs.get("map")
        if isinstance(map_prefs, dict):
            for field_name in ("mapboxStyleUrl", "terrainSource"):
                val = map_prefs.get(field_name)
                if isinstance(val, str) and _redact_url(val) != val:
                    findings.append(
                        f"Credential parameter detected in preferences.map.{field_name}."
                    )

    layers = data.get("layers")
    if isinstance(layers, list):
        for idx, layer in enumerate(layers):
            if not isinstance(layer, dict):
                continue
            lid = layer.get("id") or f"index {idx}"
            for field_name in _LAYER_CREDENTIAL_FIELDS:
                if (
                    field_name in layer
                    and _redact_layer_config_field(field_name, layer[field_name])
                    != layer[field_name]
                ):
                    findings.append(f"Credential detected in layer '{lid}' field '{field_name}'.")

    plugins = data.get("plugins")
    if isinstance(plugins, dict):
        manifest_urls = plugins.get("manifestUrls")
        if isinstance(manifest_urls, list) and any(
            isinstance(u, str) and _redact_url(u) != u for u in manifest_urls
        ):
            findings.append("Credential parameter detected in plugins.manifestUrls.")
        settings = plugins.get("settings")
        if isinstance(settings, dict):
            for plugin_id, cfg in settings.items():
                if _redact_config(cfg) != cfg:
                    findings.append(f"Credential detected in plugins.settings['{plugin_id}'].")

    for section in ("storymap", "processingHistory", "obia"):
        if (
            section in data
            and data[section] is not None
            and _redact_config(data[section]) != data[section]
        ):
            findings.append(f"Credential detected in top-level project {section}.")

    if "metadata" in data and _redact_config(data["metadata"]) != data["metadata"]:
        findings.append("Credential detected in top-level project metadata.")

    for models_key in ("models", "processingModels"):
        models = data.get(models_key)
        if isinstance(models, list):
            for idx, model in enumerate(models):
                if isinstance(model, dict) and redact_model(model) != model:
                    mid = model.get("id") or f"index {idx}"
                    findings.append(f"Credential detected in {models_key} '{mid}'.")

    app_params = data.get("appParameters")
    if isinstance(app_params, list):
        for idx, param in enumerate(app_params):
            if isinstance(param, dict) and redact_app_parameter(param) != param:
                pid = param.get("id") or f"index {idx}"
                findings.append(f"Credential detected in appParameters '{pid}'.")


def _extract_derivation_upstream_ids(
    layer: dict[str, Any],
    models_by_id: dict[str, dict[str, Any]],
    app_params_by_id: dict[str, dict[str, Any]],
) -> list[str]:
    """Extract upstream layer ids from ``layer.derivation`` (or legacy ``derivedFrom``)."""
    derivation = layer.get("derivation")
    if isinstance(derivation, dict):
        deps: list[str] = []
        kind = derivation.get("kind")
        if kind == "vector-tool":
            parameters = derivation.get("parameters")
            bindings = derivation.get("parameterBindings")
            bindings_dict = bindings if isinstance(bindings, dict) else {}
            if isinstance(parameters, dict):
                for param_key, value in parameters.items():
                    if param_key not in _VECTOR_TOOL_LAYER_PARAM_KEYS:
                        continue
                    bound_id = bindings_dict.get(param_key)
                    if (
                        isinstance(bound_id, str)
                        and app_params_by_id.get(bound_id, {}).get("type") == "aoi"
                    ):
                        continue
                    if isinstance(value, str) and value.strip():
                        deps.append(value)
                    elif isinstance(value, list):
                        for item in value:
                            if isinstance(item, str) and item.strip():
                                deps.append(item)
        elif kind == "sql-query":
            upstream_ids = derivation.get("upstreamLayerIds")
            if isinstance(upstream_ids, list):
                for uid in upstream_ids:
                    if isinstance(uid, str) and uid.strip():
                        deps.append(uid)
        elif kind == "model-graph":
            model_id = derivation.get("modelId")
            model = models_by_id.get(model_id) if isinstance(model_id, str) else None
            graph = model.get("graph") if isinstance(model, dict) else None
            if isinstance(graph, dict):

                def _collect_nodes(nodes: Any, depth: int = 0) -> None:
                    if depth > 32 or not isinstance(nodes, list):
                        return
                    for node in nodes:
                        if not isinstance(node, dict):
                            continue
                        if node.get("kind") == "input":
                            lid = node.get("layerId")
                            if isinstance(lid, str) and lid.strip():
                                deps.append(lid)
                        body = node.get("body")
                        if isinstance(body, dict):
                            _collect_nodes(body.get("nodes"), depth + 1)

                _collect_nodes(graph.get("nodes"))
        return list(dict.fromkeys(deps))

    deps = []
    derived = layer.get("derivedFrom")
    if isinstance(derived, dict):
        inputs = derived.get("inputLayerIds")
        if isinstance(inputs, list):
            deps.extend(d for d in inputs if isinstance(d, str) and d.strip())
        parent = derived.get("sourceLayerId")
        if isinstance(parent, str) and parent.strip():
            deps.append(parent)
    return list(dict.fromkeys(deps))


def validate_project(
    project_path: Path,
    *,
    strict: bool = False,
    check_files: bool = False,
    allowed_roots: tuple[Path, ...] | None = None,
) -> ValidationReport:
    """Validate a `.geolibre.json` project file for CI/CD checks.

    Checks JSON structure, layer schemas, GeoJSON coordinate validity and WGS84
    bounds, reactive dataflow DAG acyclicity, missing local files (when
    ``check_files=True``), and embedded secret patterns.
    """
    errors: list[ValidationIssue] = []
    warnings: list[ValidationIssue] = []

    if not project_path.exists():
        errors.append(
            ValidationIssue("error", "file_not_found", f"Project file not found: {project_path}")
        )
        return ValidationReport(str(project_path), False, 0, 0, errors, warnings)

    try:
        file_size = project_path.stat().st_size
        if file_size > MAX_PROJECT_BYTES:
            errors.append(
                ValidationIssue(
                    "error",
                    "file_too_large",
                    f"Project file exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB limit.",
                )
            )
            return ValidationReport(str(project_path), False, 0, 0, errors, warnings)
        with project_path.open("rb") as fh:
            raw_bytes = fh.read(MAX_PROJECT_BYTES + 1)
        if len(raw_bytes) > MAX_PROJECT_BYTES:
            errors.append(
                ValidationIssue(
                    "error",
                    "file_too_large",
                    f"Project file exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB limit.",
                )
            )
            return ValidationReport(str(project_path), False, 0, 0, errors, warnings)
        raw_text = raw_bytes.decode("utf-8-sig")
        data = json.loads(raw_text)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        errors.append(ValidationIssue("error", "invalid_json", f"Failed to parse JSON: {exc}"))
        return ValidationReport(str(project_path), False, 0, 0, errors, warnings)

    if not isinstance(data, dict):
        errors.append(
            ValidationIssue("error", "invalid_root", "Project root must be a JSON object.")
        )
        return ValidationReport(str(project_path), False, 0, 0, errors, warnings)

    layers = data.get("layers")
    if not isinstance(layers, list):
        errors.append(
            ValidationIssue("error", "missing_layers", "Project must contain a layers array.")
        )
        return ValidationReport(str(project_path), False, 0, 0, errors, warnings)

    if "version" not in data:
        warnings.append(
            ValidationIssue(
                "warning", "missing_version", "Project is missing a top-level version field."
            )
        )

    seen_ids: set[str] = set()
    dag_edges: dict[str, list[str]] = {}
    total_features = 0
    project_dir = project_path.parent

    models_by_id: dict[str, dict[str, Any]] = {}
    for models_key in ("processingModels", "models"):
        raw_models = data.get(models_key)
        if isinstance(raw_models, list):
            for model in raw_models:
                if isinstance(model, dict) and isinstance(model.get("id"), str):
                    models_by_id[model["id"]] = model

    app_params_by_id: dict[str, dict[str, Any]] = {}
    raw_params = data.get("appParameters")
    if isinstance(raw_params, list):
        for param in raw_params:
            if isinstance(param, dict) and isinstance(param.get("id"), str):
                app_params_by_id[param["id"]] = param

    for idx, layer in enumerate(layers):
        if not isinstance(layer, dict):
            errors.append(
                ValidationIssue("error", "invalid_layer", f"Layer at index {idx} is not an object.")
            )
            continue
        layer_id = layer.get("id")
        layer_name = layer.get("name")
        layer_type = layer.get("type")
        if not isinstance(layer_id, str) or not layer_id.strip():
            errors.append(
                ValidationIssue(
                    "error", "missing_layer_id", f"Layer at index {idx} lacks a valid id."
                )
            )
            layer_id = f"layer-{idx}"
        elif layer_id in seen_ids:
            errors.append(
                ValidationIssue(
                    "error", "duplicate_layer_id", f"Duplicate layer id: {layer_id}", layer_id
                )
            )
        else:
            seen_ids.add(layer_id)

        if not isinstance(layer_name, str) or not layer_name.strip():
            warnings.append(
                ValidationIssue(
                    "warning", "missing_layer_name", f"Layer '{layer_id}' lacks a name.", layer_id
                )
            )
        if not isinstance(layer_type, str) or not layer_type.strip():
            errors.append(
                ValidationIssue(
                    "error", "missing_layer_type", f"Layer '{layer_id}' lacks a type.", layer_id
                )
            )
        elif layer_type not in _KNOWN_LAYER_TYPES:
            errors.append(
                ValidationIssue(
                    "error",
                    "unknown_layer_type",
                    f"Layer '{layer_id}' has unsupported layer type '{layer_type}'.",
                    layer_id,
                )
            )

        # Reactive dataflow lineage edges
        deps = _extract_derivation_upstream_ids(layer, models_by_id, app_params_by_id)
        if deps:
            dag_edges[layer_id] = deps

        # Local file check
        if check_files:
            source_path = layer.get("sourcePath") or (
                layer.get("source", {}).get("path")
                if isinstance(layer.get("source"), dict)
                else None
            )
            if isinstance(source_path, str) and source_path.strip() and "://" not in source_path:
                candidate = Path(source_path)
                if not candidate.is_absolute():
                    candidate = project_dir / candidate
                outside_workspace = False
                if allowed_roots is not None:
                    resolved_candidate = candidate.resolve()
                    outside_workspace = not any(
                        resolved_candidate == root or root in resolved_candidate.parents
                        for root in allowed_roots
                    )
                if outside_workspace:
                    errors.append(
                        ValidationIssue(
                            "error",
                            "source_file_outside_workspace",
                            (
                                f"Layer '{layer_id}' references local file outside "
                                f"allowed workspace: {source_path}"
                            ),
                            layer_id,
                        )
                    )
                elif not candidate.exists():
                    errors.append(
                        ValidationIssue(
                            "error",
                            "missing_source_file",
                            f"Layer '{layer_id}' references missing local file: {source_path}",
                            layer_id,
                        )
                    )

        # Inline GeoJSON inspection
        geojson = layer.get("geojson")
        if isinstance(geojson, dict):
            features = geojson.get("features")
            if geojson.get("type") != "FeatureCollection" or not isinstance(features, list):
                errors.append(
                    ValidationIssue(
                        "error",
                        "invalid_geojson",
                        f"Layer '{layer_id}' geojson must be a FeatureCollection.",
                        layer_id,
                    )
                )
            else:
                total_features += len(features)
                if len(features) == 0:
                    warnings.append(
                        ValidationIssue(
                            "warning",
                            "empty_layer",
                            f"Layer '{layer_id}' contains 0 features.",
                            layer_id,
                        )
                    )
                stats: dict[str, Any] = {
                    "null_geoms": 0,
                    "invalid_geoms": 0,
                    "invalid_coords": 0,
                    "out_of_wgs84": False,
                }
                for feat in features:
                    if not isinstance(feat, dict):
                        stats["invalid_geoms"] += 1
                        continue
                    _inspect_geometry(feat.get("geometry"), stats)
                if stats["invalid_geoms"] > 0 or stats["invalid_coords"] > 0:
                    inv_g = stats["invalid_geoms"]
                    inv_c = stats["invalid_coords"]
                    errors.append(
                        ValidationIssue(
                            "error",
                            "invalid_geometry",
                            (
                                f"Layer '{layer_id}' has {inv_g} invalid geometries "
                                f"and {inv_c} non-finite coordinates."
                            ),
                            layer_id,
                        )
                    )
                if stats["null_geoms"] > 0:
                    warnings.append(
                        ValidationIssue(
                            "warning",
                            "null_geometry",
                            f"Layer '{layer_id}' contains {stats['null_geoms']} null geometries.",
                            layer_id,
                        )
                    )
                if stats["out_of_wgs84"]:
                    errors.append(
                        ValidationIssue(
                            "error",
                            "non_wgs84_coords",
                            (
                                f"Layer '{layer_id}' has coordinates outside WGS84 bounds "
                                "(possible unprojected CRS)."
                            ),
                            layer_id,
                        )
                    )

    # Check dangling DAG refs and cycles
    for layer_id, deps in dag_edges.items():
        for dep in deps:
            if dep not in seen_ids:
                errors.append(
                    ValidationIssue(
                        "error",
                        "missing_dag_dependency",
                        f"Derived layer '{layer_id}' depends on unknown layer '{dep}'.",
                        layer_id,
                    )
                )
    for cycle in _detect_dag_cycles(dag_edges):
        errors.append(
            ValidationIssue(
                "error",
                "dag_cycle",
                f"Cyclic reactive layer dependency detected: {' -> '.join(cycle)}",
            )
        )

    # Scan for credential leaks (token regexes + targeted credential field checks)
    secret_hits: list[str] = []
    _scan_secrets(data, secret_hits)
    _scan_credential_fields(data, secret_hits)
    for hit in secret_hits:
        errors.append(ValidationIssue("error", "credential_leak", hit))

    passed = len(errors) == 0 and (not strict or len(warnings) == 0)
    return ValidationReport(
        path=str(project_path),
        passed=passed,
        layer_count=len(layers),
        feature_count=total_features,
        errors=errors,
        warnings=warnings,
    )
