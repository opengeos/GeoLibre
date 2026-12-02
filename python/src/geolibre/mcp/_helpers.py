"""Validation, error-wrapping, and summary helpers shared across MCP tool modules."""

from __future__ import annotations

import functools
import inspect
import math
import re
from pathlib import Path
from typing import Any, Callable

from mcp.server.mcpserver.exceptions import ToolError

from .. import authoring
from .workspace import WorkspaceError

#: Keys that mark a loaded JSON object as a GeoLibre project. ``load_project``
#: accepts any JSON object and seeds ``layers`` when it is absent, so without
#: this check an edit tool pointed at an unrelated JSON file inside a root —
#: ``package.json``, say — would load it, apply the change, and write a project
#: over it. Every project this package or the app writes carries both keys.
#: ``layers`` is deliberately not among them: it is neither exclusive to this
#: format (other map and style configs use a top-level ``layers`` array) nor
#: reliable, since ``load_project`` normalizes it onto whatever it loaded.
PROJECT_MARKERS = ("mapView", "basemapStyleUrl")
SHOW_MAP_URI = "ui://geolibre/show-map.html"
MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"
SHOW_MAP_HTML = Path(__file__).resolve().parent.parent / "static" / "mcp" / "show-map.html"


def _require_previewable(file: Path, project: dict[str, Any]) -> None:
    missing = [key for key in ("version", "name", "mapView") if key not in project]
    if "mapView" not in missing and not isinstance(project["mapView"], dict):
        missing.append("mapView")
    if missing:
        raise WorkspaceError(
            f"{file} is not a GeoLibre project the preview can open (missing {', '.join(missing)})."
        )


_PREVIEW_MAP_VIEW_KEYS = frozenset({"center", "zoom", "bearing", "pitch"})
_PREVIEW_VECTOR_STYLE_TYPES = frozenset(
    {"geojson", "vector-tiles", "flatgeobuf", "geoparquet", "duckdb-query"}
)
_PREVIEW_RASTER_STYLE_TYPES = frozenset({"raster", "xyz", "wms", "wmts", "cog", "image"})
_PREVIEW_VECTOR_ONLY_STYLE_KEYS = frozenset(
    {"fillColor", "fillOpacity", "strokeColor", "strokeWidth", "strokeOpacity", "circleRadius"}
)
_PREVIEW_ALLOWED_STYLE_KEYS = frozenset({"opacity", *_PREVIEW_VECTOR_ONLY_STYLE_KEYS})
_PREVIEW_HEX_COLOR_RE = re.compile(
    r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"
)
_COLOR_NUM = r"(?:\d+(?:\.\d+)?|\.\d+)"
_COLOR_CHAN = rf"{_COLOR_NUM}%?"
_COLOR_ALPHA = rf"(?:{_COLOR_NUM}%?)"
_PREVIEW_RGB_COMMA_RE = re.compile(
    rf"^rgba?\(\s*{_COLOR_CHAN}\s*,\s*{_COLOR_CHAN}\s*,\s*{_COLOR_CHAN}"
    rf"(?:\s*,\s*{_COLOR_ALPHA})?\s*\)$",
    re.IGNORECASE,
)
_PREVIEW_RGB_SPACE_RE = re.compile(
    rf"^rgba?\(\s*{_COLOR_CHAN}\s+{_COLOR_CHAN}\s+{_COLOR_CHAN}"
    rf"(?:\s*/\s*{_COLOR_ALPHA})?\s*\)$",
    re.IGNORECASE,
)
_PREVIEW_HSL_COMMA_RE = re.compile(
    rf"^hsla?\(\s*[+-]?{_COLOR_NUM}(?:deg|rad|grad|turn)?\s*,\s*{_COLOR_NUM}%"
    rf"\s*,\s*{_COLOR_NUM}%(?:\s*,\s*{_COLOR_ALPHA})?\s*\)$",
    re.IGNORECASE,
)
_PREVIEW_HSL_SPACE_RE = re.compile(
    rf"^hsla?\(\s*[+-]?{_COLOR_NUM}(?:deg|rad|grad|turn)?\s+{_COLOR_NUM}%"
    rf"\s+{_COLOR_NUM}%(?:\s*/\s*{_COLOR_ALPHA})?\s*\)$",
    re.IGNORECASE,
)
_ARCGIS_VECTOR_TILE_RE = re.compile(r"/VectorTileServer(?:/|$)", re.IGNORECASE)
_ARCGIS_FEATURE_LAYER_RE = re.compile(
    r"/(?:FeatureServer|MapServer)/\d+(?:/query)?/?$",
    re.IGNORECASE,
)
_ARCGIS_RASTER_SERVICE_RE = re.compile(r"/(?:MapServer|ImageServer)(?:/|$)", re.IGNORECASE)


class _StaleProjectConflict(Exception):
    """Internal sentinel raised when on-disk SHA-256 changes before atomic replace."""

    def __init__(self, current_version: str):
        self.current_version = current_version


def _preview_style_mode(layer: dict[str, Any]) -> str | None:
    """Return the project-schema style mode (`vector` or `opacity`) for one layer.

    This enforces schema-level style compatibility (preventing vector-only keys on
    raster layers or styling non-stylable types like vector tiles or 3D tiles).
    Iframe sandbox renderability gates (e.g. auth tokens or desktop-local paths)
    are enforced separately in the preview app UI.
    """
    layer_type = str(layer.get("type", ""))
    source = layer.get("source") if isinstance(layer.get("source"), dict) else {}
    metadata = layer.get("metadata") if isinstance(layer.get("metadata"), dict) else {}

    if layer_type == "pmtiles":
        if source.get("type") == "raster" or metadata.get("pmtilesType") == "raster":
            return "opacity"
        return "vector"

    if layer_type == "arcgis":
        arcgis_type = str(metadata.get("arcgisLayerType", "")).lower()
        source_kind = str(metadata.get("sourceKind", "")).lower()
        url = str(source.get("arcgisQueryUrl") or source.get("url") or "")
        if (
            metadata.get("arcgisRawTiles") is True
            or metadata.get("arcgisSourceType") == "portal-item"
            or arcgis_type == "vector-tile"
            or source_kind == "arcgis-vector-tile"
            or source.get("arcgisSources") is not None
            or source.get("arcgisLayers") is not None
            or _ARCGIS_VECTOR_TILE_RE.search(url)
        ):
            return None
        if (
            isinstance(source.get("arcgisQueryUrl"), str)
            and source["arcgisQueryUrl"].strip()
            or arcgis_type == "feature"
            or source_kind == "arcgis-feature"
            or source.get("type") == "geojson"
            or _ARCGIS_FEATURE_LAYER_RE.search(url)
        ):
            return "vector"
        if (
            arcgis_type in {"map-service", "image-service", "map-image", "tile"}
            or source_kind in {"arcgis-map", "arcgis-image", "arcgis-raster"}
            or source.get("type") == "raster"
            or _ARCGIS_RASTER_SERVICE_RE.search(url)
        ):
            return "opacity"
        return None

    if layer_type in _PREVIEW_RASTER_STYLE_TYPES:
        return "opacity"
    if layer_type in _PREVIEW_VECTOR_STYLE_TYPES:
        return "vector"
    return None


def _validate_expected_version(expected_version: Any) -> str:
    if (
        not isinstance(expected_version, str)
        or not expected_version.strip()
        or not expected_version.isascii()
    ):
        raise ValueError("expected_version must be a non-empty ASCII version fingerprint.")
    return expected_version.strip()


def _validate_preview_number(value: Any, field: str, minimum: float, maximum: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field} must be a finite number.")
    try:
        number = float(value)
    except OverflowError as exc:
        raise ValueError(f"{field} must be a finite number.") from exc
    if not math.isfinite(number):
        raise ValueError(f"{field} must be a finite number.")
    if number < minimum or number > maximum:
        raise ValueError(f"{field} must be between {minimum} and {maximum}, got {number}.")
    return number


def _validate_preview_color(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a CSS color string.")
    trimmed = value.strip()
    if (
        not trimmed
        or len(trimmed) > 64
        or any(ord(char) < 0x20 or ord(char) >= 0x7F for char in trimmed)
    ):
        raise ValueError(f"{field} must be a valid hex, rgb(), or hsl() color.")
    if not any(
        pattern.fullmatch(trimmed)
        for pattern in (
            _PREVIEW_HEX_COLOR_RE,
            _PREVIEW_RGB_COMMA_RE,
            _PREVIEW_RGB_SPACE_RE,
            _PREVIEW_HSL_COMMA_RE,
            _PREVIEW_HSL_SPACE_RE,
        )
    ):
        raise ValueError(f"{field} must be a valid hex, rgb(), or hsl() color.")
    return trimmed


def _validate_preview_map_view(map_view: Any) -> dict[str, Any]:
    if not isinstance(map_view, dict) or not map_view:
        raise ValueError("map_view must be a non-empty object.")
    unknown = sorted(set(map_view) - _PREVIEW_MAP_VIEW_KEYS)
    if unknown:
        raise ValueError(f"Unsupported map_view keys: {', '.join(unknown)}.")
    cleaned: dict[str, Any] = {}
    if "center" in map_view:
        center = map_view["center"]
        if not isinstance(center, (list, tuple)) or len(center) != 2:
            raise ValueError("map_view.center must be [longitude, latitude].")
        lng = _validate_preview_number(center[0], "map_view.center[0]", -180.0, 180.0)
        lat = _validate_preview_number(center[1], "map_view.center[1]", -90.0, 90.0)
        cleaned["center"] = [lng, lat]
    if "zoom" in map_view:
        cleaned["zoom"] = _validate_preview_number(map_view["zoom"], "map_view.zoom", 0.0, 24.0)
    if "bearing" in map_view:
        cleaned["bearing"] = _validate_preview_number(
            map_view["bearing"], "map_view.bearing", -360.0, 360.0
        )
    if "pitch" in map_view:
        cleaned["pitch"] = _validate_preview_number(map_view["pitch"], "map_view.pitch", 0.0, 85.0)
    return cleaned


def _validate_preview_layer_visibility(layer_visibility: Any) -> dict[str, bool]:
    if not isinstance(layer_visibility, dict) or not layer_visibility:
        raise ValueError("layer_visibility must be a non-empty object of layerId -> boolean.")
    cleaned: dict[str, bool] = {}
    for layer_id, visible in layer_visibility.items():
        if not isinstance(layer_id, str) or not layer_id.strip():
            raise ValueError("Each layer_visibility key must be a non-empty layer id string.")
        if not isinstance(visible, bool):
            raise ValueError(f"layer_visibility[{layer_id!r}] must be a boolean.")
        cleaned[layer_id] = visible
    return cleaned


def _find_layer_by_exact_id(project: dict[str, Any], layer_id: Any) -> dict[str, Any]:
    if not isinstance(layer_id, str) or not layer_id.strip():
        raise ValueError("layer_id must be a non-empty string.")
    for layer in authoring.layers_of(project):
        if isinstance(layer, dict) and layer.get("id") == layer_id:
            return layer
    raise ValueError(f"Unknown layer id: {layer_id!r}.")


def _validate_preview_style(
    style: Any, layer: dict[str, Any]
) -> tuple[float | None, dict[str, Any]]:
    if not isinstance(style, dict) or not style:
        raise ValueError("style must be a non-empty object.")
    unknown = sorted(set(style) - _PREVIEW_ALLOWED_STYLE_KEYS)
    if unknown:
        raise ValueError(f"Unsupported preview style keys: {', '.join(unknown)}.")
    layer_type = str(layer.get("type", ""))
    mode = _preview_style_mode(layer)
    if mode is None:
        raise ValueError(f"Layer type {layer_type!r} does not support preview styling.")
    if mode == "opacity":
        vector_keys = sorted(set(style) & _PREVIEW_VECTOR_ONLY_STYLE_KEYS)
        if vector_keys:
            raise ValueError(
                f"Layer type {layer_type!r} supports only opacity in the preview "
                f"(unsupported keys: {', '.join(vector_keys)})."
            )
    opacity: float | None = None
    style_patch: dict[str, Any] = {}
    if "opacity" in style:
        opacity = _validate_preview_number(style["opacity"], "style.opacity", 0.0, 1.0)
    if "fillColor" in style:
        style_patch["fillColor"] = _validate_preview_color(style["fillColor"], "style.fillColor")
    if "fillOpacity" in style:
        style_patch["fillOpacity"] = _validate_preview_number(
            style["fillOpacity"], "style.fillOpacity", 0.0, 1.0
        )
    if "strokeColor" in style:
        style_patch["strokeColor"] = _validate_preview_color(
            style["strokeColor"], "style.strokeColor"
        )
    if "strokeWidth" in style:
        style_patch["strokeWidth"] = _validate_preview_number(
            style["strokeWidth"], "style.strokeWidth", 0.0, 32.0
        )
    if "strokeOpacity" in style:
        style_patch["strokeOpacity"] = _validate_preview_number(
            style["strokeOpacity"], "style.strokeOpacity", 0.0, 1.0
        )
    if "circleRadius" in style:
        style_patch["circleRadius"] = _validate_preview_number(
            style["circleRadius"], "style.circleRadius", 0.0, 64.0
        )
    return opacity, style_patch


def _require_project(file: Path, project: dict[str, Any]) -> None:
    """Refuse to rewrite a JSON file that is not a GeoLibre project.

    Args:
        file: The resolved path the project was loaded from.
        project: The loaded JSON object.

    Raises:
        WorkspaceError: If the object carries no sign of being a project.
    """
    if any(key in project for key in PROJECT_MARKERS):
        return
    raise WorkspaceError(
        f"{file} does not look like a GeoLibre project (no "
        f"{' or '.join(PROJECT_MARKERS)} key). Refusing to overwrite it; call "
        "create_project to start a new one."
    )


def _build_layer(
    builder: Callable[..., dict[str, Any]],
    *args: Any,
    style: dict[str, Any] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """Call a layer builder, reporting a colliding `style` key as a ValueError.

    Every builder takes ``**style``, so an unrecognized key is simply carried
    into the layer's style. A key that names one of the builder's own
    parameters (``source_url``, ``render_mode``, ``colormap``, ``picker``, ...)
    is different: it either arrives as a duplicate keyword and raises
    ``TypeError``, or — for a parameter this tool does not forward — binds to
    real behavior while the docstring promised style overrides. A model driving
    these tools sees only "style: object" in the schema, so guessing such a key
    is realistic, and either outcome should read back as a plain message naming
    the offending key.

    Args:
        builder: The ``geolibre.project`` layer builder to call.
        *args: Positional arguments for the builder.
        style: The caller-supplied style dict, merged in last.
        **kwargs: The tool's own keyword arguments for the builder.

    Returns:
        The built layer dict.

    Raises:
        ValueError: If a style key collides with a parameter of the builder.
    """
    style = style or {}
    # Compare against the builder's whole signature, not just the arguments this
    # tool forwards. A builder takes parameters the tool does not expose
    # (vector_layer's `picker`/`ingest_mode`, vector_tiles_layer's singular
    # `source_layer`), and those bind to real behavior rather than to **style —
    # so a model treating `style` as paint-only would silently flip them.
    reserved = {
        parameter.name
        for parameter in inspect.signature(builder).parameters.values()
        if parameter.kind is not inspect.Parameter.VAR_KEYWORD
    }
    collisions = sorted(set(style) & reserved)
    if collisions:
        raise ValueError(
            f"style keys {collisions} name parameters of this layer type, not style "
            "properties; pass them as their own arguments, or drop them."
        )
    try:
        return builder(*args, **kwargs, **style)
    except TypeError as exc:
        # A style key colliding with one of the builder's *positional*
        # parameters (name, url, data) lands here rather than above.
        raise ValueError(
            f"style contains a key this layer type takes as its own "
            f"parameter — pass it as that parameter instead ({exc})."
        ) from exc


def _reports_its_errors(fn: Callable[..., Any]) -> Callable[..., Any]:
    """Expose anticipated validation failures for synchronous and async tools.

    The MCP SDK hides unexpected exception messages from clients. Our builders,
    workspace checks, and preview checks raise ValueError for anticipated input
    failures, with explanations the caller needs to correct the request.
    Restating those as ToolError preserves their messages across the SDK
    boundary. Other exceptions remain unexpected and keep the SDK's masking.

    Args:
        fn: The synchronous or asynchronous tool function to wrap.

    Returns:
        A wrapper preserving the function's metadata and sync/async behavior.
    """
    if inspect.iscoroutinefunction(fn):

        @functools.wraps(fn)
        async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
            try:
                return await fn(*args, **kwargs)
            except ValueError as exc:
                raise ToolError(str(exc)) from exc

        return async_wrapper

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except ValueError as exc:
            raise ToolError(str(exc)) from exc

    return wrapper


def _summarize(path: Path, project: dict[str, Any], **extra: Any) -> dict[str, Any]:
    """Build a tool result: what changed, plus where the project now stands."""
    return {
        "path": str(path),
        "name": project.get("name"),
        "layerCount": len(authoring.layers_of(project)),
        **extra,
    }
