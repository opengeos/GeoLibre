"""An MCP server that authors GeoLibre projects.

Project-authoring tools apply changes through :mod:`geolibre.authoring` and
write ``.geolibre.json`` files, so the project on disk is the only state. They
need no browser, running app, or bundled web build. ``show_map`` also offers
an interactive MCP Apps preview using a bundled single-file view (read-only by
default, with explicit user-triggered save-back through session-bound,
version-checked app tools); clients without Apps support still receive its
project summary.

The ``mcp`` SDK is an optional dependency (``pip install "geolibre[mcp]"``); it
is imported here and nowhere else in the package, so the rest of ``geolibre``
keeps working without it.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import copy
import functools
import hashlib
import inspect
import math
import os
import re
import secrets
import sys
from pathlib import Path
from typing import Any, Callable, Iterator

import anyio
from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ResourceError, ToolError
from mcp.types import CallToolResult

from .. import __version__, authoring
from .. import project as _project
from ..geolibre import render_project_html
from ..legends import builtin_legend_names
from . import live
from .network import PreviewSessions, compute_file_version, fetch_resource, read_project_snapshot
from .workspace import (
    EXPORT_SUFFIXES,
    IMAGE_SUFFIXES,
    PROJECT_SUFFIXES,
    Workspace,
    WorkspaceError,
)

INSTRUCTIONS = """\
Use these tools whenever someone asks for a **map**: a choropleth, a web map, a
map of some place or dataset, or to plot/visualize data geographically. Reach
for them before writing plotting code by hand -- they produce a real
interactive map in a few calls, where geopandas/matplotlib/folium would take a
script and still give a flat image.

They author GeoLibre projects: `.geolibre.json` files that open in the GeoLibre
GIS app (desktop, web, or the `geolibre` Jupyter widget), and that `export_html`
turns into a standalone page anyone can open in a browser.

Prefer hand-written plotting code only when the ask is specifically for a static
figure (a PNG for a paper or slide), a projection GeoLibre does not render, or
number-crunching whose output happens to be tabular.

Typical flow: `create_project` -> one or more `add_*_layer` calls -> style and
frame it (`style_layer`, `classify_layer`, `set_view`, `add_legend`) ->
`export_html` if the user wants something they can open in a browser directly.

After building or changing a map, `show_map` previews it inline in clients that
support MCP Apps (an interactive map that opens read-only and lets the user
explicitly save camera, layer visibility, or bounded layer styling back to the
project, or share a selected feature with the conversation); elsewhere it
returns the same summary `describe_project` would start from.

When GeoLibre Desktop is open, the `live_*` tools change that map on screen.
The user opens Processing → Jupyter Notebook once so the desktop relay is
listening; the panel can be closed after that. Call `live_status` first. Use
the file tools when the deliverable is a saved `.geolibre.json`, and `live_*`
when the user is looking at the app and wants it to move now. A live edit
stays in the open session until the user saves the project in the app.
Processing (buffer, clip, dissolve, ...) runs in the app, so it is live-only:
`live_list_algorithms`, then `live_run_algorithm`.

Beyond layers: `set_labels` and `set_layer_filter` label and filter a layer's
features, `set_plugin_state` stores a plugin's saved state, and
`set_story_map` / `add_story_chapter` build a scroll-driven story map.

Pick the layer tool by what the data *is*, not by file extension alone:
- `add_geojson_layer`  - vector data inlined into the project (a URL, a local
  file, or literal GeoJSON). Best for small/medium vector data you want to
  style, classify, or ship self-contained.
- `add_vector_layer`   - a large remote vector file (FlatGeobuf, GeoParquet,
  GeoJSON) read in place rather than inlined.
- `add_raster_layer`   - a Cloud Optimized GeoTIFF (COG).
- `add_tile_layer`     - a raster XYZ tile template with {z}/{x}/{y}.
- `add_planetary_computer_layer` - Microsoft Planetary Computer imagery
  (Sentinel-2, Landsat, NAIP, DEMs) by collection: one STAC item, or a
  date-range mosaic. Needs no tile URL or credentials.
- `add_tiles_layer`    - PMTiles or a vector tile service.
- `add_ogc_layer`      - a WMS or WMTS endpoint.
- `add_lidar_layer`    - a LAS/LAZ/COPC/EPT point cloud by URL.
- `add_3d_tiles_layer` - an OGC 3D Tiles tileset (URL or Cesium Ion asset id),
  or an ArcGIS I3S scene layer URL.
- `add_cesium_ion_layer` - a Cesium Ion asset (tileset or imagery) by id, 3D globe only.
- `add_czml_layer`     - a CZML dynamic 3D scene (orbits, vehicle tracks) by URL or
  inline packets, 3D globe only.

Layers are referenced by id or by display name. `describe_project` is the cheap
way to see what a project currently holds; it never echoes back inlined
feature data.
"""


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


#: How long ``live_set_plugin_active`` waits for a plugin to turn on and
#: register its tools.
PLUGIN_ACTIVATION_TIMEOUT_SECONDS = 30.0

#: How long ``live_call_plugin_tool`` waits for a plugin tool's result.
PLUGIN_TOOL_TIMEOUT_SECONDS = 120.0


def build_server(workspace: Workspace) -> MCPServer:
    """Create the MCP server, with every tool bound to *workspace*.

    Args:
        workspace: The directories the server may read and write within.

    Returns:
        A configured :class:`mcp.server.MCPServer`, not yet running.
    """
    server = MCPServer(
        name="geolibre",
        title="GeoLibre project authoring",
        instructions=INSTRUCTIONS,
        version=__version__,
    )

    def tool(**kwargs: Any) -> Callable[[Callable[..., Any]], Any]:
        """Register a tool, restating its anticipated failures for the caller.

        Stands in for ``@server.tool()`` on every tool below, so none of them can
        be registered without :func:`_reports_its_errors`; a bare
        ``@server.tool()`` would silently mask that tool's validation messages.

        Args:
            **kwargs: Forwarded to :meth:`MCPServer.tool` unchanged.

        Returns:
            The decorator to apply to the tool function.
        """
        register = server.tool(**kwargs)
        return lambda fn: register(_reports_its_errors(fn))

    preview_sessions = PreviewSessions()

    @contextlib.contextmanager
    def edit(path: str) -> Iterator[tuple[Path, dict[str, Any]]]:
        """Load a project, yield it for mutation, and save it back.

        The write happens only if the body returns normally, so a tool that
        raises part-way leaves the file on disk untouched. The destination has
        to pass the same extension allowlist `create_project` writes through,
        and to look like a project, so no tool can rewrite an unrelated JSON
        file that happens to sit inside a root.
        """
        file = workspace.resolve_output(path, suffixes=PROJECT_SUFFIXES, overwrite=True)
        with preview_sessions.project_write_lock(file):
            if not file.is_file():
                raise WorkspaceError(f"File not found: {file}")
            project = authoring.load_project(file)
            _require_project(file, project)
            yield file, project
            authoring.save_project(file, project)

    def load_geojson(data: Any) -> tuple[dict[str, Any], str | None]:
        """Coerce a GeoJSON input to a FeatureCollection and its source URL.

        A remote URL is fetched by ``load_featurecollection`` (which rejects
        non-public hosts); a local path is confined to the workspace first,
        since that helper would otherwise read anywhere the process can.
        """
        if isinstance(data, str):
            text = data.strip()
            if text.startswith(("http://", "https://")):
                return _project.load_featurecollection(text), text
            if not text.startswith(("{", "[")):
                local = workspace.resolve(text, must_exist=True)
                return _project.load_featurecollection(str(local)), None
        return _project.load_featurecollection(data), None

    def add(path: str, layer: dict[str, Any], index: int | None) -> dict[str, Any]:
        """Insert a built layer into the project at *path* and save."""
        with edit(path) as (file, project):
            layer_id = authoring.add_layer(project, layer, index=index)
        return _summarize(file, project, layerId=layer_id, layerName=layer.get("name"))

    # -- project lifecycle ----------------------------------------------------

    @tool()
    def create_project(
        path: str,
        name: str = "Untitled Project",
        center: list[float] | None = None,
        zoom: float | None = None,
        basemap: str | None = None,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Start a new map. The first call whenever someone asks for one.

        Use this for "make me a map of X", "a choropleth of Y", "show this data
        on a map", "build a web map", or any request whose deliverable is a map
        rather than a number or a static figure. Call it before writing any
        plotting code: the map that comes out is interactive and styleable, and
        `export_html` turns it into a page anyone can open in a browser.

        Creates a GeoLibre project (`.geolibre.json`). Follow it with the
        `add_*_layer` tools to put data on the map.

        Args:
            path: Where to write the project, ending in `.json` (conventionally
                `.geolibre.json`).
            name: The project's display name.
            center: Initial map center as `[longitude, latitude]`.
            zoom: Initial zoom level (0 is the whole world, ~14 is a city).
            basemap: A basemap name (`liberty`, `bright`, `positron`, `dark`,
                `fiord`) or a MapLibre style JSON URL. See `list_catalog`.
            overwrite: Replace the file if it already exists.

        Returns:
            The path written and the project's starting state.
        """
        file = workspace.resolve_output(path, suffixes=PROJECT_SUFFIXES, overwrite=overwrite)
        # `overwrite` says "replace the project there", not "replace whatever is
        # there". PROJECT_SUFFIXES admits any `.json`, so without this an agent
        # retrying with overwrite=True after an "already exists" error could
        # destroy an unrelated config. A file that cannot be read as a project
        # at all — malformed, not an object, oversized — is the case to refuse
        # hardest, not the one where the check falls away.
        with preview_sessions.project_write_lock(file):
            if file.exists():
                try:
                    existing = authoring.load_project(file)
                except ValueError as exc:
                    raise WorkspaceError(
                        f"{file} exists and could not be read as a GeoLibre project ({exc}). "
                        "Refusing to overwrite it; delete it first if it is not wanted."
                    ) from exc
                _require_project(file, existing)
            project = _project.build_empty_project(name, center=center)
            if zoom is not None:
                # Through set_view so the initial zoom is clamped to [0, 24] exactly
                # as a later set_view call would clamp it.
                authoring.set_view(project, zoom=zoom)
            if basemap:
                authoring.set_basemap(project, basemap)
            authoring.save_project(file, project)
        return _summarize(file, project, mapView=project["mapView"])

    @tool()
    def describe_project(path: str) -> dict[str, Any]:
        """Summarize a project: its camera, basemap, layers, and map controls.

        Inlined feature data is reported as a count, never echoed back, so this
        is safe to call on a project holding a large GeoJSON layer.

        Args:
            path: Path to the `.geolibre.json` file.

        Returns:
            The project overview, including one summary per layer.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        return {"path": str(file), **authoring.describe_project(project)}

    @tool()
    def list_catalog() -> dict[str, Any]:
        """List the named basemaps, color ramps, legend presets, and plugin ids.

        Call this before guessing a basemap or colormap name; the names here are
        the ones the app renders identically.

        Returns:
            The basemap name-to-URL mapping, the color ramp names accepted by
            `classify_layer` and `add_colorbar`, the built-in legend presets,
            and the built-in plugin ids `set_plugin_state` accepts.
        """
        return {
            "basemaps": authoring.basemap_catalog(),
            "colorRamps": authoring.color_ramp_names(),
            "legendPresets": builtin_legend_names(),
            "pluginStateIds": sorted(_project.PLUGIN_STATE_IDS),
            "workspaceRoots": [str(root) for root in workspace.roots],
        }

    # -- adding layers --------------------------------------------------------

    @tool()
    def add_geojson_layer(
        path: str,
        name: str,
        data: str,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Put vector data on the map: points, lines, or polygons.

        The usual way to add a dataset you want to see and style, from a URL, a
        file, or GeoJSON you built yourself. The data travels inside the project
        file, so the result is self-contained and is the only kind
        `classify_layer` can turn into a choropleth. For a large remote file you
        would rather not inline, use `add_vector_layer`.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            data: An `http(s)://` URL, a file path inside the workspace, or
                literal GeoJSON text (a FeatureCollection, Feature, or bare
                geometry). Capped at 50 MB.
            style: Style overrides, e.g. `{"fillColor": "#ff0000",
                "strokeWidth": 1, "circleRadius": 4}`.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        # `data` is loaded inside the edit context, so the destination clears
        # every check `edit` makes — confinement, extension, and that the file
        # really is a project — before a 50 MB fetch or read is paid for.
        with edit(path) as (file, project):
            collection, source_url = load_geojson(data)
            layer = _build_layer(
                _project.geojson_layer,
                name,
                collection,
                source_url=source_url,
                style=style,
            )
            layer_id = authoring.add_layer(project, layer, index=index)
        return _summarize(file, project, layerId=layer_id, layerName=layer.get("name"))

    @tool()
    def add_sql_query_layer(
        path: str,
        name: str,
        data: str,
        sql: str,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a DuckDB query definition and an embedded GeoJSON result.

        This tool stores a supplied result without executing SQL. The result
        renders immediately on open. Refresh in the app executes the query
        against the other project layers using SQL Workspace table names.

        Args:
            path: Destination .geolibre.json file in the workspace.
            name: Layer display name.
            data: Result GeoJSON text, public URL, or workspace file, capped at
                50 MB. Source layers for refresh must also be in the project.
            sql: Non-empty DuckDB SQL statement that produced the result.
            style: Layer style overrides, such as fillColor or circleRadius.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer id and the updated project summary.

        Raises:
            ValueError: If the result, SQL, or style options are invalid.
        """
        with edit(path) as (file, project):
            collection, _source_url = load_geojson(data)
            layer = _build_layer(_project.sql_query_layer, name, collection, sql, style=style)
            layer_id = authoring.add_layer(project, layer, index=index)
        return _summarize(file, project, layerId=layer_id, layerName=layer.get("name"))

    @tool()
    def add_vector_layer(
        path: str,
        name: str,
        url: str,
        render_mode: str = "geojson",
        data_format: str | None = None,
        source_layer: str | None = None,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a remote vector file read in place instead of inlined.

        Use for FlatGeobuf, GeoParquet, or large GeoJSON served over HTTP, where
        copying the data into the project would be wasteful.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: URL of the vector file.
            render_mode: How the app renders it: `geojson` (load into a GeoJSON
                source) or `tiles` (tile it in the browser as you pan).
            data_format: Override the format detected from the URL (e.g.
                `flatgeobuf`, `geoparquet`, `geojson`).
            source_layer: Source layer name, for multi-layer sources.
            style: Style overrides.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _build_layer(
            _project.vector_layer,
            name,
            url,
            render_mode=render_mode,
            data_format=data_format,
            source_layer=source_layer,
            style=style,
        )
        return add(path, layer, index)

    @tool()
    def add_raster_layer(
        path: str,
        name: str,
        url: str,
        bands: list[int] | None = None,
        colormap: str | None = None,
        rescale: list[list[float]] | None = None,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a Cloud Optimized GeoTIFF (COG) raster layer.

        The URL must be publicly readable and CORS-enabled: the app fetches the
        tiles from the browser.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: URL of the COG.
            bands: 1-based band indices to render, e.g. `[1]` for single-band or
                `[1, 2, 3]` for RGB.
            colormap: A ramp name for single-band data (see `list_catalog`).
            rescale: Per-band `[min, max]` value ranges, e.g. `[[0, 3000]]`.
            style: Style overrides.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _build_layer(
            _project.cog_layer,
            name,
            url,
            bands=bands,
            colormap=colormap,
            rescale=rescale,
            style=style,
        )
        return add(path, layer, index)

    @tool()
    def add_tile_layer(
        path: str,
        name: str,
        url: str,
        tile_size: int = 256,
        attribution: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a raster XYZ tile layer from a `{z}/{x}/{y}` URL template.

        This is how you add OpenStreetMap-style raster basemaps and imagery
        services. A vector *style* (as opposed to tiles) belongs in
        `set_basemap` instead.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: Tile URL template containing `{z}`, `{x}`, and `{y}`.
            tile_size: Tile edge in pixels, usually 256.
            attribution: Attribution text to credit the source.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.tile_layer(name, url, tile_size=tile_size, attribution=attribution)
        return add(path, layer, index)

    @tool()
    def add_planetary_computer_layer(
        path: str,
        collection: str,
        item: str | None = None,
        name: str | None = None,
        datetime: str | None = None,
        bbox: list[float] | None = None,
        preset: str | None = None,
        assets: list[str] | None = None,
        expression: str | None = None,
        rescale: list[float] | None = None,
        colormap: str | None = None,
        max_cloud_cover: float | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add Microsoft Planetary Computer imagery (Sentinel-2, Landsat, NAIP, DEMs, ...).

        With `item` the layer draws that one STAC item. Without it the layer is
        a mosaic: every item of the collection matching `datetime` and
        `max_cloud_cover`, composited into one seamless layer (for example a
        low-cloud Sentinel-2 summer composite). No credentials are needed and
        nothing is fetched while authoring: GeoLibre's Planetary Computer panel
        builds the layer when it opens the project.

        Render it with a named `preset`, or with `assets` / `expression` plus
        `rescale` and `colormap`. With none of them the collection's default
        preset applies. Presets: sentinel-2-l2a has true-color, false-color,
        ndvi, ndwi, nbr, ndbi, swir; landsat-c2-l2 has true-color, false-color,
        ndvi, ndwi, nbr, thermal; naip has rgb, cir, ndvi; cop-dem-glo-30 and
        cop-dem-glo-90 have elevation, hillshade.

        Args:
            path: Path to the `.geolibre.json` file.
            collection: STAC collection id, e.g. `sentinel-2-l2a`.
            item: STAC item id to draw; omit for a mosaic of the collection.
            name: The layer's display name; defaults to the item id or collection.
            datetime: Mosaic only. Date range as `start/end`, e.g.
                `2024-06-01/2024-08-31`.
            bbox: `[west, south, east, north]` extent of the layer.
            preset: A render preset name for the collection, e.g. `ndvi`.
            assets: Asset names to render, e.g. `["B08", "B04", "B03"]`.
            expression: Band math over assets, e.g. `(B08-B04)/(B08+B04)`.
            rescale: `[min, max]` value range stretched to the output colors.
            colormap: Named colormap for a single-band or expression render.
            max_cloud_cover: Mosaic only. Keep items at or below this cloud
                cover percentage.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.planetary_computer_layer(
            collection,
            item,
            name=name,
            datetime=datetime,
            bbox=bbox,
            preset=preset,
            assets=assets,
            expression=expression,
            rescale=rescale,
            colormap=colormap,
            max_cloud_cover=max_cloud_cover,
        )
        return add(path, layer, index)

    @tool()
    def add_ogc_layer(
        path: str,
        name: str,
        service: str,
        endpoint: str,
        layers: str | None = None,
        styles: str = "",
        image_format: str = "image/png",
        transparent: bool = True,
        tile_size: int = 256,
        version: str | None = "1.1.1",
        crs: str | None = None,
        bounds: list[float] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a WMS or WMTS service layer.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            service: `wms` or `wmts`.
            endpoint: The service endpoint. For `wmts`, a full tile URL
                template.
            layers: WMS layer name(s), comma-separated. Required for `wms`.
            styles: WMS style name(s); the server default when empty.
            image_format: WMS image MIME type.
            transparent: Request a transparent background (WMS).
            tile_size: Tile edge in pixels.
            version: WMS protocol version, e.g. `1.1.1` or `1.3.0`.
            crs: The CRS WMS tiles are requested in; `EPSG:3857` when
                omitted. Check the capabilities first: if the layer does not
                list EPSG:3857, pass a CRS it does list, preferably a
                geographic one (`EPSG:4326`, `EPSG:4258`, `EPSG:6706`,
                `CRS:84`), otherwise a projected `EPSG:<code>` such as
                `EPSG:25832`. The desktop app redraws those tiles into Web
                Mercator; the web build and `export_html` pages cannot show
                them.
            bounds: The layer's extent as `[west, south, east, north]` in
                WGS84. A service layer has no geometry to derive it from, so
                without this "zoom to layer" cannot reach it. Read it from the
                capabilities document: `EX_GeographicBoundingBox` for WMS,
                `ows:WGS84BoundingBox` for WMTS. Both are already lon/lat,
                unlike a WMS 1.3.0 `BoundingBox CRS="EPSG:4326"`.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.

        Raises:
            ValueError: If `service` is not `wms` or `wmts`, if `layers` is
                missing for `wms`, if `bounds` is not four finite numbers
                with valid latitudes, or if `crs` is not a supported CRS or
                is given for `wmts`.
        """
        if service == "wmts":
            if crs is not None:
                # A WMTS template carries its own tile matrix set; there is no
                # GetMap request for a CRS to change.
                raise ValueError("add_ogc_layer: 'crs' applies only to service='wms'")
            layer = _project.wmts_layer(name, endpoint, tile_size=tile_size, bounds=bounds)
        elif service == "wms":
            if not layers:
                raise ValueError("add_ogc_layer: 'layers' is required when service='wms'")
            layer = _project.wms_layer(
                name,
                endpoint,
                layers,
                styles=styles,
                image_format=image_format,
                transparent=transparent,
                tile_size=tile_size,
                version=version,
                crs=crs,
                bounds=bounds,
            )
        else:
            raise ValueError(f"service must be 'wms' or 'wmts', got {service!r}")
        return add(path, layer, index)

    @tool()
    def add_wfs_layer(
        path: str,
        name: str,
        endpoint: str,
        type_name: str,
        version: str = "2.0.0",
        output_format: str = "application/json",
        srs_name: str | None = "EPSG:4326",
        max_features: int | None = 1000,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a WFS feature type as a vector layer.

        Nothing is downloaded now: the app requests the features from the
        service each time the project opens, so the layer stays current.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            endpoint: The WFS service endpoint.
            type_name: The feature type, e.g. `topp:states`.
            version: WFS protocol version, e.g. `2.0.0` or `1.1.0`.
            output_format: Requested format; it must yield GeoJSON.
            srs_name: Response CRS, or null to omit it.
            max_features: Feature cap per request, or null for all.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.wfs_layer(
            name,
            endpoint,
            type_name,
            version=version,
            output_format=output_format,
            srs_name=srs_name,
            max_features=max_features,
        )
        return add(path, layer, index)

    @tool()
    def add_arcgis_layer(
        path: str,
        name: str,
        url: str,
        service: str = "map",
        tiled: bool = False,
        sublayers: str | None = None,
        rendering_rule: dict[str, Any] | str | None = None,
        max_features: int | None = None,
        bounds: list[float] | None = None,
        attribution: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add an ArcGIS REST service layer (MapServer, ImageServer, FeatureServer).

        `map` and `image` draw the service as raster tiles from its export
        endpoint. `feature` loads the features in view from the layer's query
        endpoint when the project opens (MapLibre renderer). Token-protected
        services are not supported. For a VectorTileServer use
        `add_arcgis_vector_tile_layer`.
        With `tiled=True`, public map/image cache metadata is fetched and its
        Web Mercator XYZ grid is validated before the project is changed.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: `.../MapServer`, `.../ImageServer`, or a feature layer URL
                such as `.../FeatureServer/0`.
            service: `map`, `image`, or `feature`.
            tiled: Use a validated map/image cache rather than dynamic export.
                Incompatible grids and raw LERC caches are refused. Cannot be
                combined with sublayers or a rendering rule. Public metadata
                reads are limited to 2 MiB with a 30-second socket inactivity
                timeout and an elapsed-time check between reads.
            sublayers: MapServer sublayer ids to show, e.g. `0,2`.
            rendering_rule: ImageServer rendering rule, e.g.
                `{"rasterFunction": "Hillshade"}`.
            max_features: Feature service cap on features loaded per view.
            bounds: `[west, south, east, north]` in WGS84, so "zoom to layer"
                can reach a service layer.
            attribution: Attribution text (the service's copyright).
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.arcgis_layer(
            name,
            url,
            service=service,
            tiled=tiled,
            sublayers=sublayers,
            rendering_rule=rendering_rule,
            max_features=max_features,
            bounds=bounds,
            attribution=attribution,
        )
        return add(path, layer, index)

    @tool()
    def add_arcgis_vector_tile_layer(
        path: str,
        url: str,
        name: str | None = None,
        bounds: list[float] | None = None,
        attribution: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add an ArcGIS VectorTileServer drawn with the service's own style.

        The service description and default style are read now and stored on
        the layer the way the app saves one, so the project opens with the
        service's cartography on every renderer. Public metadata reads are
        limited to 2 MiB (description) and 8 MiB (style) with a 30-second
        deadline each; a style the app cannot draw is refused before the
        project changes. Tokens and portal item ids are not supported.

        Args:
            path: Path to the `.geolibre.json` file.
            url: The `.../VectorTileServer` URL.
            name: The layer's display name; defaults to the service name.
            bounds: `[west, south, east, north]` in WGS84 for "zoom to layer",
                instead of the style's or service's extent.
            attribution: Attribution text instead of the service credit.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.arcgis_vector_tile_layer(url, name, bounds=bounds, attribution=attribution)
        return add(path, layer, index)

    @tool()
    def add_zarr_layer(
        path: str,
        name: str,
        url: str,
        variable: str,
        selector: dict[str, Any] | None = None,
        clim: list[float] | None = None,
        colormap: str | None = None,
        bounds: list[float] | None = None,
        crs: str | None = None,
        index: int | None = None,
        icechunk_branch: str | None = None,
    ) -> dict[str, Any]:
        """Add one variable of a Zarr data cube (climate, ocean, imagery stacks).

        The app draws it when the project opens. Public Icechunk repositories
        reopen on the saved branch; local stores require a session-only reader.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: An `https://`, `s3://`, or `gs://` Zarr store URL.
            variable: The array to draw, e.g. `tas`.
            selector: Values for the non-spatial dimensions, e.g.
                `{"time": 0}`.
            clim: `[min, max]` color range.
            colormap: Colormap name, e.g. `viridis`.
            bounds: `[west, south, east, north]` when the store has no
                coordinate arrays.
            crs: The store's CRS when it is not EPSG:4326.
            index: Draw-order position; appended on top when omitted.
            icechunk_branch: Branch of a public HTTP(S) Icechunk repository.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.zarr_layer(
            name,
            url,
            variable,
            icechunk_branch=icechunk_branch,
            selector=selector,
            clim=clim,
            colormap=colormap,
            bounds=bounds,
            crs=crs,
        )
        return add(path, layer, index)

    @tool()
    def add_video_layer(
        path: str,
        name: str,
        urls: list[str],
        coordinates: list[list[float]],
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a georeferenced video overlay.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            urls: `https://` video URLs, the first preferred and the rest
                format fallbacks (e.g. MP4 then WebM).
            coordinates: Four `[lng, lat]` corners: top-left, top-right,
                bottom-right, bottom-left.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        return add(path, _project.video_layer(name, list(urls), coordinates), index)

    @tool()
    def add_tiles_layer(
        path: str,
        name: str,
        url: str,
        kind: str = "pmtiles",
        tile_type: str = "vector",
        source_layers: list[str] | None = None,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a PMTiles archive or a vector tile service.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: PMTiles archive URL, or a `{z}/{x}/{y}.pbf` template for
                `kind="vector-tiles"`.
            kind: `pmtiles` or `vector-tiles`.
            tile_type: For PMTiles, whether the archive holds `vector` or
                `raster` tiles.
            source_layers: Named layers within the tileset to draw.
            style: Style overrides.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        if kind == "pmtiles":
            layer = _build_layer(
                _project.pmtiles_layer,
                name,
                url,
                tile_type=tile_type,
                source_layers=source_layers,
                style=style,
            )
        elif kind == "vector-tiles":
            layer = _build_layer(
                _project.vector_tiles_layer,
                name,
                url,
                source_layers=source_layers,
                style=style,
            )
        else:
            raise ValueError(f"kind must be 'pmtiles' or 'vector-tiles', got {kind!r}")
        return add(path, layer, index)

    @tool()
    def add_lidar_layer(
        path: str,
        name: str,
        url: str,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a LiDAR point cloud from a LAS, LAZ, COPC or EPT URL.

        COPC and EPT stream by level of detail; LAS/LAZ download whole. The app
        re-streams it when the project opens, and its Point Cloud Annotation
        plugin can label its points.

        Args:
            path: Path to the `.geolibre.json` file.
            name: Layer display name.
            url: HTTP(S) URL of a `.las`, `.laz`, `.copc.laz` file or an EPT
                `ept.json`.
            index: Draw-order position; omit to add on top.

        Returns:
            A summary of the added layer.
        """
        return add(path, _project.lidar_layer(name, url), index)

    @tool()
    def add_spaceborne_lidar_layer(
        path: str,
        input_file: str,
        name: str | None = None,
        beams: list[str] | None = None,
        fields: list[str] | None = None,
        quality_filter: bool = True,
        bbox: list[float] | None = None,
        max_points: int = 100_000,
        color_by: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add ICESat-2 (ATL06, ATL08) or GEDI (L2A, L2B, L4A) footprints from an HDF5 granule.

        Reads a local granule the way the app's Add Data → ICESat-2 / GEDI
        does: one point per segment or shot, the product's quality filter, and
        `beam`, `beam_type`, `time` and `distance_km` on every point, colored by
        the product's main field. The points are stored in the project, so the
        granule is not needed afterwards. Needs `geolibre[spaceborne]`.

        Args:
            path: Path to the `.geolibre.json` file.
            input_file: The `.h5` granule, inside the workspace.
            name: Layer display name; `"<product> <file name>"` when omitted.
            beams: Beams to read (`gt1l`..`gt3r` or `BEAM0000`..`BEAM1011`); all
                when omitted.
            fields: Field names (`h_canopy`, `rh50`) or dataset paths relative to
                the beam; the product defaults when omitted.
            quality_filter: Drop footprints the product's quality flag rejects.
            bbox: `[west, south, east, north]` to keep only footprints inside.
            max_points: Cap on points; every beam is thinned evenly to stay under it.
            color_by: Field to color by; the main field when omitted, `""` for
                one color.
            index: Draw-order position; omit to add on top.

        Returns:
            A summary of the added layer, with the product and how many
            footprints were read, matched and kept.
        """
        from geolibre.spaceborne_lidar import spaceborne_lidar_layer

        file = workspace.resolve(input_file, must_exist=True)
        if file.suffix.lower() not in (".h5", ".hdf5", ".he5"):
            raise ValueError("The granule must be an .h5 (HDF5) file.")
        # Read inside edit() so a bad project path fails before the granule read.
        with edit(path) as (project_file, project):
            layer, result = spaceborne_lidar_layer(
                file,
                name,
                beams=beams,
                fields=fields,
                quality_filter=quality_filter,
                bbox=bbox,
                max_points=max_points,
                color_by=color_by,
            )
            layer_id = authoring.add_layer(project, layer, index=index)
        summary = _summarize(project_file, project, layerId=layer_id, layerName=layer.get("name"))
        summary["footprints"] = {
            "product": result.product,
            "total": result.total,
            "matched": result.matched,
            "kept": result.kept,
        }
        return summary

    @tool()
    def get_point_cloud_annotations(path: str) -> dict[str, Any]:
        """Read the point labels and 3D boxes saved by the point cloud annotator.

        Args:
            path: Path to the `.geolibre.json` file.

        Returns:
            Per source URL, how many points were relabelled per class and how
            many points each instance (object) id holds; the project's custom
            classes; the 3D vectors (`kind` polyline/polygon/keypoint with
            `points` [lng, lat, elevation m]); and every saved 3D box
            (`class_code`, `center` [lng, lat, elevation m], `size` [length,
            width, height] m, `yaw` radians from east, `status`
            new/reviewed/flagged, and free-form `attributes`).
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        annotations = _project.point_cloud_annotations(project)
        # Source URLs can be signed (e.g. a presigned S3 link); report them the
        # way the rest of the project is shared, with credentials stripped.
        labels: dict[str, dict[str, int]] = {}
        for url, nodes in annotations["labels"].items():
            url = _project.redact_url(url)
            # Two signed links to one cloud redact to the same URL: merge them.
            counts = labels.setdefault(url, {})
            for edits in nodes.values():
                for code in edits.values():
                    counts[str(code)] = counts.get(str(code), 0) + 1
        boxes = [{**box, "url": _project.redact_url(box["url"])} for box in annotations["boxes"]]
        # Instances as point counts per id, like the labels, not every point.
        instances: dict[str, dict[str, int]] = {}
        for url, nodes in annotations["instances"].items():
            counts = instances.setdefault(_project.redact_url(url), {})
            for edits in nodes.values():
                for instance in edits.values():
                    counts[str(instance)] = counts.get(str(instance), 0) + 1
        return {
            "labels": labels,
            "instances": instances,
            "boxes": boxes,
            "vectors": [
                {**vector, "url": _project.redact_url(vector["url"])}
                for vector in annotations["vectors"]
            ],
            "classes": annotations["classes"],
        }

    @tool()
    def set_point_cloud_classes(path: str, classes: list[dict[str, Any]]) -> dict[str, Any]:
        """Define the point cloud annotator's custom classes (its label schema).

        Custom classes extend the ASPRS standard classes (0-18) with codes the
        annotator can assign; the LiDAR layer draws them in their colour and
        names them in its legend. Existing labels, instances and boxes are kept.

        Args:
            path: Path to the `.geolibre.json` file.
            classes: `{"code", "name", "color"}` objects: `code` an integer
                19-255 (64-255 are the ASPRS user range), `name` text, `color`
                `"#rrggbb"`. An empty list clears them.

        Returns:
            The project summary with the classes as saved.
        """
        with edit(path) as (file, project):
            saved = authoring.set_point_cloud_classes(project, classes)
        return _summarize(file, project, classes=saved)

    def lidar_source(project: dict[str, Any], url: str) -> str:
        """Check `url` is one of the project's LiDAR layers and return it."""
        urls = authoring.lidar_source_urls(project)
        if url not in urls:
            listed = ", ".join(_project.redact_url(item) for item in urls) or "none"
            raise ValueError(
                f"No LiDAR layer in the project uses that URL (LiDAR layers: {listed})."
            )
        return url

    def point_cloud_file(path: str) -> Path:
        """Resolve an existing LAS/LAZ/COPC file inside the workspace."""
        file = workspace.resolve(path, must_exist=True)
        if file.suffix.lower() not in (".las", ".laz"):
            raise ValueError("The point cloud file must be a .las or .laz (COPC) file.")
        return file

    @tool()
    def prelabel_point_cloud(
        path: str,
        url: str,
        input_file: str,
        tool: str = "ground",
        only_unclassified: bool = True,
    ) -> dict[str, Any]:
        """Pre-label a LiDAR layer's points with a Whitebox classifier, headlessly.

        Runs the same classifiers as the app's Pre-label on a local copy of the
        layer's LAS/LAZ/COPC file and saves the changed classes as annotator
        labels for that layer (keyed by COPC node and index, so they apply when
        the app streams the layer). Needs `geolibre[pointcloud]`.

        Args:
            path: Path to the `.geolibre.json` file.
            url: The LiDAR layer's source URL the labels belong to.
            input_file: A local copy of that point cloud (same file as `url`).
            tool: `ground` (ground vs. other) or `ground-vegetation` (also marks
                vegetation).
            only_unclassified: Only relabel points still 0 or 1, keeping every
                class the survey or a user already set.

        Returns:
            How many points were relabelled into each class.
        """
        from geolibre import pointcloud as _pointcloud

        file = point_cloud_file(input_file)
        with edit(path) as (project_file, project):
            source = lidar_source(project, url)
            current, _ = _pointcloud.labels_for_source(project, source)
            labels = _pointcloud.prelabel_point_cloud(
                file, tool, current=current, only_unclassified=only_unclassified
            )
            authoring.merge_point_labels(project, source, labels)
        counts: dict[str, int] = {}
        for edits in labels.values():
            for code in edits.values():
                counts[str(code)] = counts.get(str(code), 0) + 1
        return _summarize(
            project_file,
            project,
            url=_project.redact_url(source),
            tool=tool,
            relabelled=sum(counts.values()),
            classes=counts,
        )

    @tool()
    def write_labeled_point_cloud(
        path: str,
        url: str,
        input_file: str,
        output_file: str,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Write a LiDAR layer's file with the project's point labels applied.

        Streams a local copy of the layer's LAS/LAZ/COPC file chunk by chunk and
        writes every point with the annotator's saved classes (and instance ids,
        as a uint32 `instance` dimension) applied, so labels made on the
        streamed view cover the full-resolution file. COPC input is written as
        plain LAS/LAZ. Needs `geolibre[pointcloud]`.

        Args:
            path: Path to the `.geolibre.json` file.
            url: The LiDAR layer's source URL whose labels to apply.
            input_file: A local copy of that point cloud.
            output_file: The `.las` or `.laz` file to write.
            overwrite: Replace an existing output file.

        Returns:
            How many points were written, relabelled and given an instance.
        """
        from geolibre import pointcloud as _pointcloud

        file = point_cloud_file(input_file)
        output = workspace.resolve_output(
            output_file, suffixes=(".las", ".laz"), overwrite=overwrite
        )
        if output == file:
            raise ValueError("The output must be a different file from the input.")
        project = authoring.load_project(workspace.resolve(path, must_exist=True))
        source = lidar_source(project, url)
        labels, instances = _pointcloud.labels_for_source(project, source)
        result = _pointcloud.write_labeled_point_cloud(file, output, labels, instances)
        return {"output": str(output), "url": _project.redact_url(source), **result}

    @tool()
    def add_3d_tiles_layer(
        path: str,
        name: str,
        url: str | None = None,
        ion_asset_id: int | None = None,
        altitude_offset: float = 0,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add an OGC 3D Tiles tileset (photogrammetry meshes, 3D buildings).

        Pass either a `tileset.json` URL or a Cesium Ion asset id. An Ion asset
        (for example 96188, Cesium OSM Buildings) renders on the 3D globe only,
        which loads it with the app's Cesium Ion token.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: URL of the tileset's `tileset.json`, or of an ArcGIS I3S
                scene layer (`.../SceneServer/layers/<n>`).
            ion_asset_id: A Cesium Ion asset id, instead of `url`.
            altitude_offset: Metres to shift the tileset vertically, to correct
                a tileset that floats above or sinks below the terrain.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.three_d_tiles_layer(
            name, url, ion_asset_id=ion_asset_id, altitude_offset=altitude_offset
        )
        return add(path, layer, index)

    @tool()
    def add_cesium_ion_layer(
        path: str,
        name: str,
        asset_id: int,
        kind: str = "3d-tiles",
        altitude_offset: float = 0,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a Cesium Ion asset (a 3D Tiles tileset or imagery) by asset id.

        Renders on the 3D globe only (set the project's `primaryRenderer` to
        `"cesium"`), which loads the asset with the app's Cesium Ion token; the
        token is never written to the project.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            asset_id: The Cesium Ion asset id (a positive integer).
            kind: `"3d-tiles"` for a tileset or `"imagery"` for an imagery asset.
            altitude_offset: Metres to shift a tileset vertically.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.cesium_ion_layer(
            name, asset_id, kind=kind, altitude_offset=altitude_offset
        )
        return add(path, layer, index)

    @tool()
    def add_czml_layer(
        path: str,
        name: str,
        url: str | None = None,
        data: list[dict[str, Any]] | dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a CZML (Cesium Language) dynamic 3D scene: orbits, tracks, moving models.

        Pass either the URL of a `.czml` document or its packets inline. Renders
        on the 3D globe only (set the project's `primaryRenderer` to
        `"cesium"`), which follows the document's `clock` packet for playback.

        Args:
            path: Path to the `.geolibre.json` file.
            name: The layer's display name.
            url: An `http(s)://` URL of a `.czml` document.
            data: The CZML packet array (or a single packet) to inline instead
                of a URL; the first packet is normally
                `{"id": "document", "version": "1.0"}`.
            index: Draw-order position; appended on top when omitted.

        Returns:
            The new layer's id and the project's updated layer count.
        """
        layer = _project.czml_layer(name, url=url, data=data)
        return add(path, layer, index)

    @tool()
    def add_cesium_kml_layer(
        path: str,
        name: str,
        url: str | None = None,
        data: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add native KML/KMZ with document styles, overlays, and network links.

        Supply a document URL, inline XML, or a KMZ data URL. Renders on the
        globe only; set the project's primaryRenderer to "cesium".
        """
        return add(path, _project.cesium_kml_layer(name, url=url, data=data), index)

    # -- editing layers -------------------------------------------------------

    @tool()
    def update_layer(
        path: str,
        layer: str,
        name: str | None = None,
        visible: bool | None = None,
        opacity: float | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Rename a layer, toggle it, set its opacity, or reorder it.

        Only the arguments you pass take effect; the rest are left alone.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            name: A new display name.
            visible: Whether the layer draws.
            opacity: Opacity from 0 (invisible) to 1 (opaque).
            index: New draw-order position; 0 is the bottom of the stack.

        Returns:
            A summary of the updated layer.
        """
        with edit(path) as (file, project):
            summary = authoring.update_layer(
                project, layer, name=name, visible=visible, opacity=opacity, index=index
            )
        return _summarize(file, project, layer=summary)

    @tool()
    def remove_layer(path: str, layer: str) -> dict[str, Any]:
        """Remove a layer from the project.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.

        Returns:
            The removed layer's id and the project's updated layer count.
        """
        with edit(path) as (file, project):
            layer_id = authoring.remove_layer(project, layer)
        return _summarize(file, project, removedLayerId=layer_id)

    @tool()
    def duplicate_layer(
        path: str,
        layer: str,
        name: str | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Duplicate an existing layer with a new layer id.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The source layer's id or display name.
            name: Optional display name for the copy (defaults to `<name> copy`).
            index: Optional draw-order position; appended on top when omitted.

        Returns:
            A summary of the newly created layer copy.
        """
        with edit(path) as (file, project):
            summary = authoring.duplicate_layer(project, layer, name=name, index=index)
        return _summarize(file, project, layer=summary)

    @tool()
    def style_layer(path: str, layer: str, style: dict[str, Any]) -> dict[str, Any]:
        """Set style properties on a layer, merging with what is already there.

        Common keys: `fillColor`, `fillOpacity`, `strokeColor`, `strokeWidth`,
        `strokeOpacity` (0-1), `strokeDash` (dash and gap lengths in multiples
        of the width, `[]` for solid, e.g. `[4, 2]`), `strokeBlur` (px),
        `circleRadius` (point size), `textColor`, `textSize`, `minZoom`,
        `maxZoom`. For a data-driven choropleth use `classify_layer` instead of
        writing the `vectorStyle*` keys by hand.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            style: The style keys to set. Keys you omit keep their values.

        Returns:
            The layer's full style after the merge.
        """
        with edit(path) as (file, project):
            merged = authoring.apply_style(project, layer, style)
        return _summarize(file, project, style=merged)

    @tool()
    def set_layer_popup(
        path: str,
        layer: str,
        fields: list[Any] | None = None,
        click: bool | None = None,
        title: str | None = None,
        title_expression: str | None = None,
        body_expression: str | None = None,
        show_feature_id: bool | None = None,
        max_width: int | None = None,
        image_height: int | None = None,
        tooltip: list[str] | None = None,
        merge: bool = False,
    ) -> dict[str, Any]:
        """Choose what a layer shows when a feature is clicked or hovered.

        Without a popup config a layer shows its name and every visible
        property. A config narrows that to the fields you list, in your order,
        under your labels and formats.

        Each entry of `fields` is either a property name or an object with
        `field` plus any of: `label`, `kind` (`auto`, `text`, `number`, `date`,
        `link`, or `image` — `link` renders an http(s) URL as an anchor and
        `image` renders one as a thumbnail), `hover`, `decimals`, `thousands`,
        `date_format` (`date`, `datetime`, `time`, `iso`, `year`), `prefix`,
        `suffix`, and `link_label`.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            fields: The fields to show, in display order.
            click: False suppresses the click popup for this layer.
            title: Property whose value titles the popup instead of the name.
            title_expression: MapLibre expression source producing the title.
            body_expression: MapLibre expression source producing the body as
                one block of text instead of the field rows.
            show_feature_id: False drops the synthetic `id` row.
            max_width: Widest the click popup may draw, in CSS pixels (288 to
                1200). The viewport still caps it.
            image_height: Tallest an `image` field's thumbnail may draw inside
                the popup, in CSS pixels (40 to 1200). Thumbnails keep their
                aspect ratio, so raise `max_width` too for a landscape photo to
                use the extra height.
            tooltip: Property names to show in a hover tooltip. An empty list
                turns the tooltip off.
            merge: Merge into the layer's existing popup config instead of
                replacing it.

        Returns:
            The layer's popup config after the change.
        """
        with edit(path) as (file, project):
            config = authoring.set_popup(
                project,
                layer,
                fields,
                click=click,
                title=title,
                title_expression=title_expression,
                body_expression=body_expression,
                show_feature_id=show_feature_id,
                max_width=max_width,
                image_height=image_height,
                tooltip=tooltip,
                merge=merge,
            )
        return _summarize(file, project, popup=config)

    @tool()
    def clear_popup(path: str, layer: str) -> dict[str, Any]:
        """Drop a layer's custom popup config, restoring the app's default popup.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.

        Returns:
            A summary of the updated layer.
        """
        with edit(path) as (file, project):
            summary = authoring.clear_popup(project, layer)
        return _summarize(file, project, layer=summary)

    @tool()
    def set_layer_metadata(
        path: str,
        layer: str,
        title: str | None = None,
        abstract: str | None = None,
        keywords: list[str] | None = None,
        license: str | None = None,
        attribution: str | None = None,
        contact: dict[str, str] | None = None,
        lineage: str | None = None,
        temporal_start: str | None = None,
        temporal_end: str | None = None,
        links: list[Any] | None = None,
        merge: bool = True,
    ) -> dict[str, Any]:
        """Describe a layer for catalogs: title, abstract, keywords, license, and more.

        This is the layer's descriptive metadata the app shows in its Metadata
        dialog, exports as a STAC Item, and writes into GeoParquet exports. It
        changes nothing about how the layer draws.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            title: Human-readable title.
            abstract: Free-text summary of the data.
            keywords: Keywords describing the data.
            license: SPDX license identifier (e.g. `CC-BY-4.0`) or free text.
            attribution: Credit line for the data's producers.
            contact: Object with any of `name`, `email`, `organization`.
            lineage: How the data was produced: sources and processing steps.
            temporal_start: ISO 8601 date (`YYYY-MM-DD`) or date-time the data
                starts covering.
            temporal_end: ISO 8601 date or date-time the data stops covering.
            links: URLs, or objects with `href` plus optional `rel` and `title`.
            merge: Keep the fields you do not pass (the default). False
                replaces the whole block with exactly what you pass.

        Returns:
            The layer's descriptive metadata after the change.
        """
        fields: dict[str, Any] = {
            key: value
            for key, value in {
                "title": title,
                "abstract": abstract,
                "keywords": keywords,
                "license": license,
                "attribution": attribution,
                "contact": contact,
                "lineage": lineage,
                "links": links,
            }.items()
            if value is not None
        }
        with edit(path) as (file, project):
            if temporal_start is not None or temporal_end is not None:
                # The two bounds are separate parameters, so merge them one by
                # one: passing only a start keeps the stored end, and vice versa.
                stored: dict[str, Any] = {}
                if merge:
                    current = authoring.find_layer(project, layer).get("descriptiveMetadata")
                    extent = current.get("temporalExtent") if isinstance(current, dict) else None
                    stored = extent if isinstance(extent, dict) else {}
                fields["temporal_extent"] = (
                    temporal_start if temporal_start is not None else stored.get("start"),
                    temporal_end if temporal_end is not None else stored.get("end"),
                )
            metadata = authoring.set_layer_metadata(project, layer, merge=merge, **fields)
        return _summarize(file, project, descriptiveMetadata=metadata)

    @tool()
    def classify_layer(
        path: str,
        layer: str,
        column: str,
        class_count: int = 5,
        colormap: str = "viridis",
        scheme: str = "equal-interval",
    ) -> dict[str, Any]:
        """Color a layer by the values in one numeric column: a choropleth.

        This is the tool for "choropleth", "thematic map", "color the states by
        population", "shade by density", or any request to map a quantity onto
        existing shapes. It computes the class breaks and colors for you, so you
        do not need to build a color scale by hand.

        Works on layers whose GeoJSON is inlined in the project (those added
        with `add_geojson_layer`). Use `list_layer_properties` first if you do
        not know the column names.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            column: The numeric feature property to classify.
            class_count: Number of classes, clamped to 2-12.
            colormap: A color ramp name (see `list_catalog`).
            scheme: `equal-interval` (even value ranges) or `quantile` (even
                feature counts per class).

        Returns:
            The computed symbology, including its class breaks and colors.
        """
        with edit(path) as (file, project):
            fragment = authoring.classify_layer(
                project,
                layer,
                column,
                class_count=class_count,
                colormap=colormap,
                scheme=scheme,
            )
        return _summarize(file, project, symbology=fragment)

    @tool()
    def list_layer_properties(path: str, layer: str) -> dict[str, Any]:
        """List the feature properties of a layer, with sample values.

        Reveals what a layer can be styled or classified by. Only works on
        layers whose GeoJSON is inlined in the project.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.

        Returns:
            A mapping of property name to up to 25 distinct sample values.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        target = authoring.find_layer(project, layer)
        return {
            "path": str(file),
            "layerId": target.get("id"),
            "layerName": target.get("name"),
            "properties": authoring.layer_properties(target),
        }

    # -- camera, basemap, and controls ---------------------------------------

    @tool()
    def set_renderer(path: str, renderer: str, pane_id: str | None = None) -> dict[str, Any]:
        """Select maplibre, cesium, mapbox, or arcgis for the primary map or a secondary pane ID."""
        with edit(path) as (file, project):
            authoring.set_renderer(project, renderer, pane_id=pane_id)
        return _summarize(file, project, renderer=renderer, paneId=pane_id)

    @tool()
    def set_projection(path: str, projection: str) -> dict[str, Any]:
        """Set the map projection for the project (`globe` or `mercator`).

        Args:
            path: Path to the `.geolibre.json` file.
            projection: Either `"globe"` or `"mercator"`.

        Returns:
            The saved projection name and project summary.
        """
        with edit(path) as (file, project):
            saved = authoring.set_projection(project, projection)
        return _summarize(file, project, projection=saved)

    @tool()
    def set_map_layout(
        path: str, rows: int, cols: int, view_kinds: list[str] | None = None, sync_view: bool = True
    ) -> dict[str, Any]:
        """Set a 1–4 row/column grid; view_kinds lists each pane renderer, primary first."""
        with edit(path) as (file, project):
            panes = authoring.set_map_layout(
                project, rows, cols, view_kinds=view_kinds, sync_view=sync_view
            )
        return _summarize(file, project, secondaryMapViews=panes)

    @tool()
    def set_view(
        path: str,
        center: list[float] | None = None,
        zoom: float | None = None,
        bearing: float | None = None,
        pitch: float | None = None,
        bbox: list[float] | None = None,
    ) -> dict[str, Any]:
        """Set the camera the project opens at.

        Pass `bbox` to frame an area and have the center and zoom computed for
        it; the fit assumes a typical desktop map pane, so treat the resulting
        zoom as approximate. Pass `center`/`zoom` to set them exactly.

        Args:
            path: Path to the `.geolibre.json` file.
            center: `[longitude, latitude]`.
            zoom: Zoom level, 0 (world) to 24 (building).
            bearing: Map rotation in degrees; 0 is north-up.
            pitch: Tilt in degrees, 0 (straight down) to 85.
            bbox: `[min_lng, min_lat, max_lng, max_lat]` to frame. Applied
                before `center`/`zoom`, so those still win if both are given
                (and the framed box is then dropped, not left describing an
                extent the camera no longer shows).

        Returns:
            The project's camera after the change.
        """
        with edit(path) as (file, project):
            if bbox is not None:
                authoring.fit_bounds(project, bbox)
            view = authoring.set_view(
                project, center=center, zoom=zoom, bearing=bearing, pitch=pitch
            )
        return _summarize(file, project, mapView=view)

    @tool()
    def set_basemap(path: str, basemap: str) -> dict[str, Any]:
        """Set the project's background basemap.

        Args:
            path: Path to the `.geolibre.json` file.
            basemap: A basemap name (`liberty`, `bright`, `positron`, `dark`,
                `fiord`) or a MapLibre style JSON URL.

        Returns:
            The resolved basemap style URL.
        """
        with edit(path) as (file, project):
            url = authoring.set_basemap(project, basemap)
        return _summarize(file, project, basemapStyleUrl=url)

    @tool()
    def add_legend(
        path: str,
        title: str | None = None,
        legend_dict: dict[str, str] | None = None,
        labels: list[str] | None = None,
        colors: list[str] | None = None,
        builtin: str | None = None,
        position: str = "bottom-left",
        shape: str = "square",
    ) -> dict[str, Any]:
        """Add a legend control to the map.

        Supply the entries exactly one way: `builtin` for a preset, or
        `legend_dict` as `{label: color}`, or matching `labels` and `colors`
        lists.

        Args:
            path: Path to the `.geolibre.json` file.
            title: The legend's title. Defaults to the preset's title, or
                "Legend".
            legend_dict: Label-to-CSS-color mapping, in display order.
            labels: Item labels, paired position-wise with `colors`.
            colors: Item CSS colors, paired position-wise with `labels`.
            builtin: A preset name, e.g. `nlcd` or `esa_worldcover` (see
                `list_catalog`).
            position: `top-left`, `top-right`, `bottom-left`, or
                `bottom-right`.
            shape: Swatch shape: `square`, `circle`, or `line`.

        Returns:
            The legend that was added.
        """
        with edit(path) as (file, project):
            entry = authoring.add_legend(
                project,
                title,
                legend_dict=legend_dict,
                labels=labels,
                colors=colors,
                builtin=builtin,
                position=position,
                shape=shape,
            )
        return _summarize(file, project, legend=entry)

    @tool()
    def set_map_legend(
        path: str,
        title: str | None = None,
        position: str | None = None,
        group_by_layer: bool | None = None,
        visible: bool | None = None,
        collapsed: bool | None = None,
    ) -> dict[str, Any]:
        """Show the map legend, built from the layers' own symbology.

        This is the app's Controls > Legend panel: its rows come from each
        visible layer's style (graduated classes, categories, ramps), so it
        needs no entries. Use `add_legend` for hand-written entries instead. A
        project has one map legend; calling this again updates it.

        Args:
            path: Path to the `.geolibre.json` file.
            title: Heading above the entries. Keeps the current one when
                omitted.
            position: `top-left`, `top-right`, `bottom-left`, or
                `bottom-right`. Keeps the current corner when omitted.
            group_by_layer: Group each layer's classes under a layer heading.
                Keeps the current setting when omitted.
            visible: Whether the on-map panel is open. Keeps the current
                state when omitted; a new legend opens.
            collapsed: Whether the open panel is collapsed to its header.
                Keeps the current state when omitted.

        Returns:
            The project's map legend config.
        """
        with edit(path) as (file, project):
            legend = authoring.set_map_legend(
                project,
                title,
                position=position,
                group_by_layer=group_by_layer,
                visible=visible,
                collapsed=collapsed,
            )
        return _summarize(file, project, mapLegend=legend)

    @tool()
    def add_colorbar(
        path: str,
        colormap: str = "viridis",
        vmin: float = 0.0,
        vmax: float = 1.0,
        label: str = "",
        units: str = "",
        colors: list[str] | None = None,
        orientation: str = "vertical",
        position: str = "bottom-right",
    ) -> dict[str, Any]:
        """Add a colorbar control, for a continuous raster or graduated layer.

        Args:
            path: Path to the `.geolibre.json` file.
            colormap: A ramp name (see `list_catalog`). Ignored if `colors` is
                given.
            vmin: Value at the low end. Must be less than `vmax`.
            vmax: Value at the high end.
            label: Title shown alongside the bar.
            units: Units suffix shown with the values, e.g. `m` or `degC`.
            colors: CSS colors defining a custom gradient instead of a ramp.
            orientation: `vertical` or `horizontal`.
            position: `top-left`, `top-right`, `bottom-left`, or
                `bottom-right`.

        Returns:
            The colorbar that was added.
        """
        with edit(path) as (file, project):
            entry = authoring.add_colorbar(
                project,
                colormap=colormap,
                vmin=vmin,
                vmax=vmax,
                label=label,
                units=units,
                colors=colors,
                orientation=orientation,
                position=position,
            )
        return _summarize(file, project, colorbar=entry)

    @tool()
    def add_swipe(
        path: str,
        left_layers: list[str],
        right_layers: list[str],
        orientation: str = "vertical",
        position: float = 50,
        control_position: str = "top-right",
    ) -> dict[str, Any]:
        """Configure the split-map (swipe) comparison control.

        Args:
            path: Path to the `.geolibre.json` file.
            left_layers: Layer ids or names shown left of (or above) the
                slider. Use `__basemap__` for the basemap.
            right_layers: Layer ids or names shown right of (or below) it.
            orientation: `vertical` (slider moves left/right) or `horizontal`.
            position: Starting slider position, 0-100 percent.
            control_position: Corner for the swipe panel.

        Returns:
            The swipe configuration that was written.
        """
        with edit(path) as (file, project):
            state = authoring.add_swipe(
                project,
                left_layers=authoring.resolve_layer_ids(project, left_layers),
                right_layers=authoring.resolve_layer_ids(project, right_layers),
                orientation=orientation,
                position=position,
                control_position=control_position,
            )
        return _summarize(file, project, swipe=state)

    # -- filters, labels, plugin state ----------------------------------------

    @tool()
    def set_layer_filter(
        path: str, layer: str, expression: list[Any] | str | None = None
    ) -> dict[str, Any]:
        """Hide a layer's features that do not match a boolean expression.

        This is the saved filter the app's Select by Expression → Filter layer
        writes. The data is untouched; non-matching features are not drawn.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            expression: A boolean MapLibre expression, as an array or a JSON
                string, e.g. `[">=", ["get", "population"], 100000]` or
                `["all", ["==", ["get", "state"], "TN"], [">", ["get", "pop"], 0]]`.
                Omit it (or pass null) to clear the filter.

        Returns:
            The layer summary with the filter now set.
        """
        with edit(path) as (file, project):
            summary = authoring.set_layer_filter(project, layer, expression)
        return _summarize(file, project, layer=summary)

    @tool()
    def set_floor_picker(
        path: str,
        layer: str,
        field: str | None = "level",
        level: str | float | None = None,
        mode: str | None = None,
    ) -> dict[str, Any]:
        """Link a multi-floor layer to the app's on-map floor picker.

        The picker lists the floors found in `field` across every linked layer
        and draws one floor, or a floor and the ones below it. It reads
        OpenStreetMap `level` values ("0", "0;1", "-1-0"), numbers and IMDF
        ordinals.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            field: The property holding the floor. Pass null to unlink the layer.
            level: The floor to show, e.g. "0" or -1. Applies to every linked
                layer. Omit it to keep the floor already shown; pass mode "all"
                to show every floor.
            mode: "only" (the default for a level), "below" to also show the
                floors under it, or "all".

        Returns:
            The layer summary with its `levelFilter`.
        """
        with edit(path) as (file, project):
            summary = authoring.set_floor_picker(project, layer, field, level, mode=mode)
        return _summarize(file, project, layer=summary)

    @tool()
    def set_labels(
        path: str,
        layer: str,
        field: str | None = None,
        expression: list[Any] | str | None = None,
        enabled: bool | None = None,
        placement: str | None = None,
        size: float | None = None,
        color: str | None = None,
        halo_color: str | None = None,
        halo_width: float | None = None,
        min_zoom: float | None = None,
        max_zoom: float | None = None,
        allow_overlap: bool | None = None,
        anchor: str | None = None,
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Label a vector layer's features from a property or an expression.

        Settings you omit keep the layer's current label settings, so a call
        can restyle labels without restating the field.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or display name.
            field: Property whose value becomes the label text.
            expression: MapLibre expression for the label text, overriding
                `field`, e.g. `["concat", ["get", "name"], " (", ["get", "pop"], ")"]`.
                An empty string clears it.
            enabled: False hides the labels but keeps their settings, true
                shows them. Omitted, they keep their current state (on for a
                layer that had no labels).
            placement: `point` (at the feature or centroid) or `line` (along
                lines).
            size: Text size in pixels.
            color: Text color (CSS).
            halo_color: Halo color drawn behind the text.
            halo_width: Halo width in pixels.
            min_zoom: Lowest zoom labels show at (0-24).
            max_zoom: Highest zoom labels show at (0-24).
            allow_overlap: Draw colliding labels instead of hiding them.
            anchor: Where the text sits relative to its point: `center`,
                `left`, `right`, `top`, `bottom`, `top-left`, `top-right`,
                `bottom-left`, `bottom-right`.
            options: Further settings by name: `offset_x`, `offset_y`,
                `rotation`, `max_width`, `transform` (`none`, `uppercase`,
                `lowercase`), `number_format`, `number_decimals`,
                `number_locale`, `dedupe` (`off`, `unique`, `concatenate`),
                and the data-defined `size_expression`, `color_expression`,
                `opacity_expression`, `visibility_expression`,
                `priority_expression`.

        Returns:
            The layer's full label settings after the change.
        """
        named = {
            "placement": placement,
            "size": size,
            "color": color,
            "halo_color": halo_color,
            "halo_width": halo_width,
            "min_zoom": min_zoom,
            "max_zoom": max_zoom,
            "allow_overlap": allow_overlap,
            "anchor": anchor,
        }
        extra = dict(options or {})
        clash = sorted(set(extra) & ({"field", "expression", "enabled"} | set(named)))
        if clash:
            raise ValueError(f"pass {clash} as arguments, not inside options")
        with edit(path) as (file, project):
            labels = authoring.set_labels(
                project,
                layer,
                field,
                expression=expression,
                enabled=enabled,
                **named,
                **extra,
            )
        return _summarize(file, project, labels=labels)

    @tool()
    def set_plugin_state(
        path: str,
        plugin_id: str,
        state: Any = None,
        position: str | None = None,
        activate: bool = True,
        allow_unknown: bool = False,
        clear: bool = False,
    ) -> dict[str, Any]:
        """Store a plugin's saved state in the project, as the app saves it.

        Each plugin reads its own state shape when the project opens -- the
        Time Slider (`maplibre-gl-time-slider`) its timeline config, a grid
        plugin its resolution, and so on. Use `add_swipe`, `add_legend` and
        `add_colorbar` for those three controls instead; they validate their
        state. `list_catalog` lists the built-in plugin ids.

        Args:
            path: Path to the `.geolibre.json` file.
            plugin_id: A built-in plugin id, or an external plugin's id with
                `allow_unknown`.
            state: The plugin's settings object, as plain JSON. Omit it to
                keep the stored settings and change only `position` or
                `activate`.
            position: Control corner: `top-left`, `top-right`, `bottom-left`,
                or `bottom-right`.
            activate: Start the plugin active when the project opens.
            allow_unknown: Accept an id that is not a built-in plugin (one
                loaded from a manifest URL).
            clear: Remove the stored settings only; activation and position
                are left as they were.

        Returns:
            The plugin id, whether it is active, its position, and its state.
        """
        with edit(path) as (file, project):
            stored = authoring.set_plugin_state(
                project,
                plugin_id,
                state,
                position=position,
                activate=activate,
                allow_unknown=allow_unknown,
                clear=clear,
            )
        return _summarize(file, project, plugin=stored)

    # -- story map ------------------------------------------------------------

    @tool()
    def set_story_map(
        path: str,
        title: str | None = None,
        subtitle: str | None = None,
        byline: str | None = None,
        footer: str | None = None,
        theme: str | None = None,
        show_markers: bool | None = None,
        marker_color: str | None = None,
        inset: bool | None = None,
        inset_position: str | None = None,
        hide_chapter_nav: bool | None = None,
        start_slide: str | None = None,
        end_slide: str | None = None,
    ) -> dict[str, Any]:
        """Set a story map's title block and presentation settings.

        A story map is the scroll-driven narrative presented from Project →
        Story Map; add its chapters with `add_story_chapter`.

        Args:
            path: Path to the `.geolibre.json` file.
            title: Story title.
            subtitle: Subtitle under the title.
            byline: Author line.
            footer: Closing text.
            theme: `light` or `dark`.
            show_markers: Drop a marker at each chapter's location.
            marker_color: Marker color (CSS).
            inset: Show an overview inset map.
            inset_position: Inset corner: `top-left`, `top-right`,
                `bottom-left`, or `bottom-right`.
            hide_chapter_nav: Start with the chapter list hidden.
            start_slide: Intro slide: `none`, `blank`, `black`, `global`, or
                `adjacent`.
            end_slide: Closing slide, same choices as `start_slide`.

        Returns:
            The story settings and each chapter's id and title.
        """
        with edit(path) as (file, project):
            story = authoring.set_story_map(
                project,
                title=title,
                subtitle=subtitle,
                byline=byline,
                footer=footer,
                theme=theme,
                show_markers=show_markers,
                marker_color=marker_color,
                inset=inset,
                inset_position=inset_position,
                hide_chapter_nav=hide_chapter_nav,
                start_slide=start_slide,
                end_slide=end_slide,
            )
        return _summarize(file, project, storymap=story)

    @tool()
    def add_story_chapter(
        path: str,
        title: str,
        description: str = "",
        center: list[float] | None = None,
        zoom: float | None = None,
        pitch: float | None = None,
        bearing: float | None = None,
        image: str | None = None,
        alignment: str = "left",
        hidden: bool = False,
        map_animation: str = "flyTo",
        rotate_animation: bool = False,
        on_enter: list[dict[str, Any]] | None = None,
        on_exit: list[dict[str, Any]] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a chapter to the project's story map.

        A camera value you omit is taken from the project's saved view.

        Args:
            path: Path to the `.geolibre.json` file.
            title: Chapter heading.
            description: Chapter body text.
            center: Camera target `[lng, lat]`.
            zoom: Camera zoom (0-24).
            pitch: Camera tilt in degrees (0-85).
            bearing: Camera rotation in degrees.
            image: Image URL shown in the chapter panel.
            alignment: Text panel position: `left`, `center`, `right`, or
                `full`.
            hidden: Hide the text panel while still moving the map.
            map_animation: `flyTo`, `easeTo`, or `jumpTo`.
            rotate_animation: Slowly rotate the camera after arriving.
            on_enter: Layer opacity changes on entering the chapter, as
                `{"layer": <id or name>, "opacity": 0-1, "duration": ms}`.
            on_exit: Layer opacity changes on leaving the chapter.
            index: 0-based position to insert at; appended when omitted.

        Returns:
            The chapter that was added, including its id.
        """
        with edit(path) as (file, project):
            chapter = authoring.add_story_chapter(
                project,
                title,
                description=description,
                center=center,
                zoom=zoom,
                pitch=pitch,
                bearing=bearing,
                image=image,
                alignment=alignment,
                hidden=hidden,
                map_animation=map_animation,
                rotate_animation=rotate_animation,
                on_enter=on_enter,
                on_exit=on_exit,
                index=index,
            )
        return _summarize(file, project, chapter=chapter)

    @tool()
    def remove_story_chapter(path: str, chapter: str | int) -> dict[str, Any]:
        """Remove a story chapter.

        Args:
            path: Path to the `.geolibre.json` file.
            chapter: The chapter's id, title, or 0-based index.

        Returns:
            The story settings and the remaining chapters.
        """
        with edit(path) as (file, project):
            story = authoring.remove_story_chapter(project, chapter)
        return _summarize(file, project, storymap=story)

    @tool()
    def move_story_chapter(path: str, chapter: str | int, index: int) -> dict[str, Any]:
        """Reorder a story chapter.

        Args:
            path: Path to the `.geolibre.json` file.
            chapter: The chapter's id, title, or 0-based index.
            index: The 0-based position to move it to.

        Returns:
            The story settings and the chapters in their new order.
        """
        with edit(path) as (file, project):
            story = authoring.move_story_chapter(project, chapter, index)
        return _summarize(file, project, storymap=story)

    @tool()
    def add_bookmark(
        path: str,
        name: str,
        center: list[float] | None = None,
        zoom: float | None = None,
        pitch: float | None = None,
        bearing: float | None = None,
        folder: str | None = None,
        visible_layers: list[str] | None = None,
    ) -> dict[str, Any]:
        """Add a saved map view to the project's Bookmarks panel.

        A camera value you omit is taken from the project's saved view.

        Args:
            path: Path to the `.geolibre.json` file.
            name: Bookmark name.
            center: Camera target `[lng, lat]`.
            zoom: Camera zoom (0-24).
            pitch: Camera tilt in degrees (0-85).
            bearing: Camera rotation in degrees.
            folder: A folder id or name to file it under; a new name creates
                the folder.
            visible_layers: Layer ids or names to show when the bookmark is
                opened; the others are hidden. Omit to leave visibility alone.

        Returns:
            The bookmark that was added, including its id.
        """
        with edit(path) as (file, project):
            bookmark = authoring.add_bookmark(
                project,
                name,
                center=center,
                zoom=zoom,
                pitch=pitch,
                bearing=bearing,
                folder=folder,
                visible_layers=visible_layers,
            )
        return _summarize(file, project, bookmark=bookmark)

    @tool()
    def remove_bookmark(path: str, bookmark: str | int) -> dict[str, Any]:
        """Remove a bookmark.

        Args:
            path: Path to the `.geolibre.json` file.
            bookmark: The bookmark's id, name, or 0-based index.

        Returns:
            The remaining bookmarks.
        """
        with edit(path) as (file, project):
            bookmarks = authoring.remove_bookmark(project, bookmark)
        return _summarize(file, project, bookmarks=bookmarks)

    # -- layer groups, dashboards, print layout ------------------------------

    @tool()
    def add_layer_group(
        path: str,
        name: str,
        layers: list[str] | None = None,
        parent: str | None = None,
        collapsed: bool = False,
        visible: bool = True,
        opacity: float = 1.0,
    ) -> dict[str, Any]:
        """Add a group (folder) to the Layers panel.

        A group's visibility and opacity apply on top of each member's own.

        Args:
            path: Path to the `.geolibre.json` file.
            name: Group name.
            layers: Layer ids or names to move into the group.
            parent: A group id or name to nest this group in.
            collapsed: Start collapsed in the panel.
            visible: Group visibility.
            opacity: Group opacity, 0-1.

        Returns:
            The new group, including its id and member layer ids.
        """
        with edit(path) as (file, project):
            group = authoring.add_layer_group(
                project,
                name,
                parent=parent,
                layers=layers,
                collapsed=collapsed,
                visible=visible,
                opacity=opacity,
            )
        return _summarize(file, project, layerGroup=group)

    @tool()
    def set_layer_group(path: str, layers: list[str], group: str | None = None) -> dict[str, Any]:
        """Move layers into a Layers panel group, or out of every group.

        Args:
            path: Path to the `.geolibre.json` file.
            layers: Layer ids or names.
            group: A group id or name; null ungroups the layers.

        Returns:
            The project's groups with their member layer ids.
        """
        with edit(path) as (file, project):
            groups = authoring.set_layer_group(project, layers, group)
        return _summarize(file, project, layerGroups=groups)

    @tool()
    def remove_layer_group(path: str, group: str) -> dict[str, Any]:
        """Remove a Layers panel group. Its layers and subgroups are kept.

        Args:
            path: Path to the `.geolibre.json` file.
            group: The group's id or name.

        Returns:
            The remaining groups.
        """
        with edit(path) as (file, project):
            groups = authoring.remove_layer_group(project, group)
        return _summarize(file, project, layerGroups=groups)

    @tool()
    def add_dashboard_widget(
        path: str,
        layer: str,
        widget_type: str,
        title: str | None = None,
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add a chart or summary widget to the Dashboard panel.

        Widgets read a vector layer's attributes and follow its selection.

        Args:
            path: Path to the `.geolibre.json` file.
            layer: The layer's id or name.
            widget_type: `histogram`, `scatter`, `bar`, `line`, `box`, `pie`,
                `indicator`, `selector`, or `list`.
            title: Widget title.
            options: Type-specific settings: `field` (histogram, box,
                indicator, selector), `x_field`/`y_field` (scatter, line),
                `category`/`aggregation` (`count`, `sum`, `mean`)/
                `value_field` (bar, pie), `bins` (1-50), `color` (`#rrggbb`),
                `indicator_aggregation` (`count`, `sum`, `mean`, `min`, `max`,
                `median`), `prefix`, `suffix`, `multiple` (selector),
                `list_fields`, `sort_by`, `sort_dir`, `limit` (list).

        Returns:
            The widget that was added, including its id.
        """
        opts = dict(options or {})
        if title is not None:
            opts["title"] = title
        if "widget_id" in opts or "widgetId" in opts:
            raise ValueError("options cannot set the widget id")
        if {"project", "layer", "layer_id", "widget_type"} & opts.keys():
            raise ValueError("options cannot override project, layer, layer_id, or widget_type")
        with edit(path) as (file, project):
            widget = authoring.add_dashboard_widget(project, layer, widget_type, **opts)
        return _summarize(file, project, widget=widget)

    @tool()
    def remove_dashboard_widget(path: str, widget: str | int) -> dict[str, Any]:
        """Remove a Dashboard panel widget.

        Args:
            path: Path to the `.geolibre.json` file.
            widget: The widget's id, title, or 0-based index.

        Returns:
            The remaining dashboard.
        """
        with edit(path) as (file, project):
            dashboard = authoring.remove_dashboard_widget(project, widget)
        return _summarize(file, project, dashboard=dashboard)

    @tool()
    def set_dashboard_columns(path: str, columns: int) -> dict[str, Any]:
        """Set how many columns the Dashboard panel lays widgets out in.

        Args:
            path: Path to the `.geolibre.json` file.
            columns: 1-6.

        Returns:
            The dashboard.
        """
        with edit(path) as (file, project):
            dashboard = authoring.set_dashboard_columns(project, columns)
        return _summarize(file, project, dashboard=dashboard)

    @tool()
    def set_print_layout(
        path: str, settings: dict[str, Any], reset: bool = False
    ) -> dict[str, Any]:
        """Set the Print Layout composer's page, title, and map furniture.

        Only the settings given change. Common ones: `title`, `subtitle`,
        `paper_size` (`a4`, `a3`, `letter`, `legal`, `tabloid`, `fullhd`,
        `hd`, `uhd4k`, `square`, `custom`), `orientation` (`portrait`,
        `landscape`), `export_dpi` (72, 150, 300), `show_legend`,
        `show_scale_bar`, `show_north_arrow`, `show_footer`/`footer_text`,
        `capture_mode` (`viewport`, `extent`) with `extent_bbox`
        `[w, s, e, n]`, `show_data_table`/`table_layer_id`,
        `show_data_chart`/`chart_layer_id`, and `atlas_enabled`/
        `atlas_layer_id` (layer settings take an id or name).

        Args:
            path: Path to the `.geolibre.json` file.
            settings: Settings to change, `snake_case` or `camelCase`.
            reset: Start from the app's defaults instead of the stored
                settings.

        Returns:
            The stored Print Layout settings.
        """
        if {"project", "reset"} & settings.keys():
            raise ValueError("settings cannot override project or reset")
        with edit(path) as (file, project):
            layout = authoring.set_print_layout(project, reset=reset, **dict(settings))
        return _summarize(file, project, printLayout=layout)

    # -- export ---------------------------------------------------------------

    @tool()
    def export_html(
        path: str,
        out_path: str,
        title: str = "GeoLibre Map",
        width: str = "100%",
        height: str = "800px",
        app_url: str | None = None,
        layout: str | None = None,
        theme: str | None = None,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Turn the map into a single HTML file anyone can open in a browser.

        Call this to finish the job whenever the user wants something they can
        look at, share, or send on, rather than a project file they would need
        the GeoLibre app to open.

        The page embeds the hosted GeoLibre viewer and injects the project into
        it, so it needs no install. Layers pointing at local files will not load
        for anyone but the author; use hosted URLs for a shareable export.
        Credentials in the project are stripped on the way out.

        Args:
            path: Path to the `.geolibre.json` file.
            out_path: Where to write the `.html` file.
            title: The page's browser-tab title.
            width: CSS width of the embedded map, e.g. `100%` or `960px`.
            height: CSS height of the embedded map.
            app_url: Base URL of the GeoLibre app to embed. Defaults to the
                hosted viewer; pass a self-hosted deployment to pin a version.
            layout: Optional viewer chrome mode: `embed`, `full`, or `maponly`.
            theme: Optional UI color scheme: `light` or `dark`.
            overwrite: Replace the file if it already exists.

        Returns:
            The path written and its size in bytes.
        """
        file = workspace.resolve(path, must_exist=True)
        destination = workspace.resolve_output(
            out_path, suffixes=EXPORT_SUFFIXES, overwrite=overwrite
        )
        project = authoring.load_project(file)
        html = render_project_html(
            project,
            title=title,
            width=width,
            height=height,
            app_url=app_url,
            layout=layout,
            theme=theme,
        )
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(html, encoding="utf-8")
        return {
            "path": str(destination),
            "sourceProject": str(file),
            "bytes": len(html.encode("utf-8")),
        }

    # -- in-chat preview (MCP Apps) -----------------------------------------

    @server.resource(
        SHOW_MAP_URI,
        name="show_map_view",
        title="GeoLibre map preview",
        description=(
            "Interactive map view used by show_map. Opens read-only and supports "
            "explicit user-triggered saves via session-bound app tools."
        ),
        mime_type=MCP_APP_MIME_TYPE,
        meta={
            "ui": {
                "prefersBorder": True,
                "csp": {"connectDomains": [], "resourceDomains": []},
            }
        },
    )
    def show_map_view() -> str:
        if not SHOW_MAP_HTML.is_file():
            raise ResourceError(
                f"The map preview view is not built ({SHOW_MAP_HTML} is missing). "
                "Run `npm run build:mcp-app` from a GeoLibre checkout, or install a geolibre wheel."
            )
        return SHOW_MAP_HTML.read_text(encoding="utf-8")

    @tool(meta={"ui": {"resourceUri": SHOW_MAP_URI}})
    def show_map(path: str) -> dict[str, Any]:
        """Show an existing project as an interactive map inline.

        Clients supporting MCP Apps render the map; other clients get only the
        summary. Opening the preview never modifies the file. Inside supported
        hosts, the user can explicitly save camera, layer visibility, or
        bounded layer styling back to the same session-bound project file
        (with on-disk version checks), or share a selected feature with the AI.

        Args:
            path: Path to an existing `.geolibre.json` project in the workspace.

        Returns:
            Project summary, saved camera, and redacted basemap.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        _require_previewable(file, project)
        return _summarize(
            file,
            project,
            mapView=project["mapView"],
            basemap=_project.redact_url(project.get("basemapStyleUrl") or ""),
        )

    @tool(meta={"ui": {"visibility": ["app"]}})
    def get_map_preview(path: str) -> dict[str, Any]:
        """Internal: the project data behind the show_map preview.

        Call show_map instead; this returns the full project, including inlined
        features, and binds the preview session to the resolved project path
        and on-disk SHA-256 fingerprint for version-checked write-backs.

        Args:
            path: Path to an existing `.geolibre.json` project in the workspace.

        Returns:
            Resolved path, detached credential-redacted project, preview session
            id, and on-disk SHA-256 `projectVersion`.
        """
        file = workspace.resolve(path, must_exist=True)
        with preview_sessions.project_write_lock(file):
            raw_bytes, version = read_project_snapshot(file, max_bytes=authoring.MAX_PROJECT_BYTES)
            project = authoring.parse_project_bytes(raw_bytes, file)
            _require_previewable(file, project)
        return {
            "path": str(file),
            "project": _project.redact_credentials(project, strip_non_exportable=False),
            "previewId": preview_sessions.create(project_path=file),
            "projectVersion": version,
        }

    def _stale_conflict_response(current_version: str) -> dict[str, Any]:
        return {
            "ok": False,
            "code": "STALE_PROJECT",
            "currentVersion": current_version,
            "error": (
                "The project file changed on disk since this preview opened. "
                "Reload the preview before saving."
            ),
        }

    def _preview_write_transaction(
        preview_id: str,
        expected_version: str,
        mutate: Callable[[dict[str, Any]], dict[str, Any]],
    ) -> dict[str, Any]:
        """Execute a session-bound, version-checked preview write through authoring APIs."""
        version = _validate_expected_version(expected_version)
        bound_file = preview_sessions.authorize_project_write(preview_id)
        file = workspace.resolve_output(str(bound_file), suffixes=PROJECT_SUFFIXES, overwrite=True)
        if file != bound_file:
            raise WorkspaceError("The bound project path is no longer valid in this workspace.")
        with preview_sessions.project_write_lock(file):
            # Re-verify session inside the write lock so a closed/expired session cannot race.
            if preview_sessions.authorize_project_write(preview_id) != file:
                raise WorkspaceError("The preview session is no longer bound to this project.")
            raw_bytes, current_version = read_project_snapshot(
                file, max_bytes=authoring.MAX_PROJECT_BYTES
            )
            if not secrets.compare_digest(current_version, version):
                return _stale_conflict_response(current_version)
            project = authoring.parse_project_bytes(raw_bytes, file)
            _require_project(file, project)
            _require_previewable(file, project)
            details = mutate(project)
            payload = authoring.serialize_project_bytes(
                project, max_bytes=authoring.MAX_PROJECT_BYTES
            )

            def _recheck_before_replace() -> None:
                latest_version = compute_file_version(file, max_bytes=authoring.MAX_PROJECT_BYTES)
                if not secrets.compare_digest(latest_version, version):
                    raise _StaleProjectConflict(latest_version)

            try:
                authoring.save_project_bytes(file, payload, before_replace=_recheck_before_replace)
            except _StaleProjectConflict as conflict:
                return _stale_conflict_response(conflict.current_version)
            new_version = hashlib.sha256(payload).hexdigest()
        return {
            "ok": True,
            "projectVersion": new_version,
            "path": str(file),
            "name": project.get("name"),
            **details,
        }

    @tool(meta={"ui": {"visibility": ["app"]}})
    def save_map_preview_state(
        preview_id: str,
        expected_version: str,
        map_view: dict[str, Any] | None = None,
        layer_visibility: dict[str, bool] | None = None,
    ) -> dict[str, Any]:
        """Internal: persist explicit user-triggered camera or layer visibility changes.

        Operates strictly on the project file bound to ``preview_id`` under the
        in-process write lock and checks the file's SHA-256 fingerprint against
        ``expected_version`` before replacing it (best-effort optimistic check
        for external writers outside this server process).
        """
        if map_view is None and layer_visibility is None:
            raise ValueError("Provide map_view, layer_visibility, or both.")
        validated_view = _validate_preview_map_view(map_view) if map_view is not None else None
        validated_visibility = (
            _validate_preview_layer_visibility(layer_visibility)
            if layer_visibility is not None
            else None
        )

        def _apply(project: dict[str, Any]) -> dict[str, Any]:
            if validated_visibility is not None:
                # Verify every layer id exists before mutating anything.
                for lid in validated_visibility:
                    _find_layer_by_exact_id(project, lid)
            if validated_view is not None:
                authoring.set_view(
                    project,
                    center=validated_view.get("center"),
                    zoom=validated_view.get("zoom"),
                    bearing=validated_view.get("bearing"),
                    pitch=validated_view.get("pitch"),
                )
            if validated_visibility is not None:
                for lid, visible in validated_visibility.items():
                    authoring.update_layer(project, lid, visible=visible)
            return {
                "mapView": copy.deepcopy(project["mapView"]),
                "layerVisibility": {
                    str(layer["id"]): bool(layer.get("visible", True))
                    for layer in authoring.layers_of(project)
                    if isinstance(layer, dict) and isinstance(layer.get("id"), str)
                },
            }

        return _preview_write_transaction(preview_id, expected_version, _apply)

    @tool(meta={"ui": {"visibility": ["app"]}})
    def apply_map_preview_style(
        preview_id: str,
        expected_version: str,
        layer_id: str,
        style: dict[str, Any],
    ) -> dict[str, Any]:
        """Internal: persist explicit user-triggered bounded style changes on one layer.

        Operates strictly on the project file bound to ``preview_id`` under the
        in-process write lock and checks the file's SHA-256 fingerprint against
        ``expected_version`` before replacing it (best-effort optimistic check
        for external writers outside this server process).
        """
        if not isinstance(layer_id, str) or not layer_id.strip():
            raise ValueError("layer_id must be a non-empty string.")
        if not isinstance(style, dict) or not style:
            raise ValueError("style must be a non-empty object.")
        unknown = sorted(set(style) - _PREVIEW_ALLOWED_STYLE_KEYS)
        if unknown:
            raise ValueError(f"Unsupported preview style keys: {', '.join(unknown)}.")

        def _apply(project: dict[str, Any]) -> dict[str, Any]:
            layer = _find_layer_by_exact_id(project, layer_id)
            opacity, style_patch = _validate_preview_style(style, layer)
            if opacity is not None:
                authoring.update_layer(project, layer_id, opacity=opacity)
            if style_patch:
                authoring.apply_style(project, layer_id, style_patch)
            applied: dict[str, Any] = dict(style_patch)
            if opacity is not None:
                applied["opacity"] = layer.get("opacity")
            return {
                "layer": authoring.layer_summary(layer),
                "appliedStyle": applied,
            }

        return _preview_write_transaction(preview_id, expected_version, _apply)

    @tool(meta={"ui": {"visibility": ["app"]}})
    def approve_map_origin(preview_id: str, origin: str) -> dict[str, Any]:
        """Internal: grant this preview five minutes of access to one public origin."""
        return preview_sessions.approve(preview_id, origin)

    @tool(meta={"ui": {"visibility": ["app"]}})
    async def fetch_map_resource(
        preview_id: str,
        grant: str,
        url: str,
        offset: int | None = None,
        length: int | None = None,
    ) -> CallToolResult:
        """Internal: fetch bounded binary resource bytes through an approved grant.

        ``offset`` and ``length`` request one byte range (at most 4 MiB), which
        is how the preview reads PMTiles archives and Cloud Optimized GeoTIFFs.
        """
        result = await fetch_resource(preview_sessions, preview_id, grant, url, offset, length)
        # Avoid emitting a second, plain-text JSON copy of a potentially 4 MiB body.
        return CallToolResult(content=[], structured_content=result)

    @tool(meta={"ui": {"visibility": ["app"]}})
    def close_map_preview(preview_id: str) -> dict[str, bool]:
        """Internal: revoke one preview session; safe to call repeatedly."""
        return preview_sessions.close(preview_id)

    # -- live desktop session -------------------------------------------------
    # These talk to a loopback relay GeoLibre Desktop runs (the desktop
    # shell's own, or the Jupyter relay; see live.py). They do not write the project file;
    # the user saves in the app when the session should persist.

    @tool()
    def live_status() -> dict[str, Any]:
        """Report whether GeoLibre Desktop is listening for live commands.

        If this reports no relay, turn on Settings → Startup → "Allow AI
        agents to drive the map" in GeoLibre Desktop (or open Processing →
        Jupyter Notebook once; the panel can be closed afterwards).

        Returns:
            ``connected``, how many windows are subscribed, and the loopback
            relay URL with the token removed.
        """
        try:
            relay = live.discover()
        except live.LiveError as exc:
            return {"connected": False, "listeners": 0, "hint": str(exc)}
        if relay is None:
            return {"connected": False, "listeners": 0, "hint": live.NOT_CONNECTED}
        try:
            listeners = relay.listeners()
        except live.LiveError as exc:
            return {
                "connected": False,
                "listeners": 0,
                "url": relay.redacted_url,
                "hint": str(exc),
            }
        return {
            "connected": listeners > 0,
            "listeners": listeners,
            "url": relay.redacted_url,
        }

    @tool()
    def live_list_layers() -> list[dict[str, Any]]:
        """List the layers on the map open in GeoLibre Desktop.

        Returns:
            One dict per layer, with ``id``, ``name``, ``type``, ``visible``,
            and ``opacity``, in draw order.
        """
        value = live.require().call("listLayers")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected layer list: {value!r}")
        return value

    @tool()
    def live_get_layer(layer_id: str) -> dict[str, Any]:
        """Return metadata for one layer on the map open in GeoLibre Desktop.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            The layer dict with ``id``, ``name``, ``type``, ``visible``, and
            ``opacity``.
        """
        layers = live.require().call("listLayers")
        if not isinstance(layers, list):
            raise ValueError(f"GeoLibre returned an unexpected layer list: {layers!r}")
        for layer in layers:
            if isinstance(layer, dict) and layer.get("id") == layer_id:
                return layer
        raise ValueError(f"No layer with id {layer_id!r}")

    @tool()
    def live_list_plugins() -> list[dict[str, Any]]:
        """List the plugins installed in GeoLibre Desktop.

        Returns:
            One dict per plugin with ``id``, ``name``, ``active``, and ``tools``:
            the assistant tools of an active plugin (``name``, ``description``,
            ``inputSchema``), empty for an inactive one.
        """
        return live.require().call("listPlugins")

    @tool()
    def live_set_plugin_active(plugin_id: str, active: bool) -> bool:
        """Turn an installed plugin on or off, as the Plugins menu does.

        Only plugins that declare assistant tools can be turned on or off this
        way. The change is saved with the project, as from the Plugins menu.
        If the call times out, the plugin may still turn on: check
        ``live_list_plugins``.
        Turning one on waits for it to register its tools.

        Returns:
            Whether the plugin is on afterwards.
        """
        # Activation can lazy-load the plugin and then wait up to 3 s for its
        # tools, longer than the relay's 5 s default leaves room for.
        relay = live.require()
        try:
            return relay.call(
                "setPluginActive",
                {"pluginId": plugin_id, "active": active},
                timeout=PLUGIN_ACTIVATION_TIMEOUT_SECONDS,
            )
        except live.LiveError as error:
            # After a timeout the app may still finish turning the plugin on.
            raise live.LiveError(
                f"{error} Check live_list_plugins for the plugin's current state."
            ) from error

    @tool()
    async def live_call_plugin_tool(
        plugin_id: str, tool: str, arguments: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Run one assistant tool of an active plugin and return its result.

        Args:
            plugin_id: The plugin's id, from ``live_list_plugins``.
            tool: The tool's ``name`` as the plugin declares it, from
                ``live_list_plugins``.
            arguments: Arguments matching the tool's ``inputSchema``; omit for
                a tool that takes none.

        Cancelling the call asks the app to stop the tool (best effort).

        Returns:
            ``pluginId``, ``tool``, and ``result``: the JSON the tool returned.
            A bare number, boolean, or null comes back as a string.
        """
        relay = await anyio.to_thread.run_sync(live.require)
        token = secrets.token_hex(16)
        try:
            result = await anyio.to_thread.run_sync(
                functools.partial(
                    relay.call,
                    "callPluginTool",
                    {
                        "pluginId": plugin_id,
                        "tool": tool,
                        "arguments": arguments or {},
                        "token": token,
                    },
                    timeout=PLUGIN_TOOL_TIMEOUT_SECONDS,
                ),
                abandon_on_cancel=True,
            )
        except (anyio.get_cancelled_exc_class(), live.LiveError):
            # A cancelled call, a relay timeout, or a lost connection can all
            # leave the tool running in the app. So can an error reply: the
            # relay sends the call to every listening window and returns the
            # first answer, so another window may still be running it. Tell
            # them all to stop. An unknown token is a no-op there, and a
            # cancel that cannot be delivered must not replace the original
            # error.
            with anyio.move_on_after(3, shield=True), contextlib.suppress(live.LiveError):
                await anyio.to_thread.run_sync(
                    relay.call,
                    "cancelPluginTool",
                    {"token": token},
                    abandon_on_cancel=True,
                )
            raise
        return {"pluginId": plugin_id, "tool": tool, "result": result}

    @tool()
    def live_get_view() -> dict[str, Any]:
        """Return the current camera of the map open in GeoLibre Desktop.

        Returns:
            A dict with ``center`` (``[lng, lat]``), ``zoom``, ``bearing``,
            ``pitch``, and ``bbox`` (``[west, south, east, north]``).
        """
        value = live.require().call("getView")
        if not isinstance(value, dict):
            raise ValueError(f"GeoLibre returned an unexpected view: {value!r}")
        return value

    @tool()
    def live_set_view(
        lng: float,
        lat: float,
        zoom: float | None = None,
        bearing: float | None = None,
        pitch: float | None = None,
    ) -> dict[str, Any]:
        """Jump the camera of the map open in GeoLibre Desktop without animation.

        Args:
            lng: Target longitude.
            lat: Target latitude.
            zoom: Optional zoom level. ``0`` is the world, about ``14`` is a city.
            bearing: Optional camera bearing in degrees.
            pitch: Optional camera pitch in degrees.

        Returns:
            The camera fields that were sent.
        """
        params: dict[str, Any] = {"center": [float(lng), float(lat)]}
        if zoom is not None:
            params["zoom"] = float(zoom)
        if bearing is not None:
            params["bearing"] = float(bearing)
        if pitch is not None:
            params["pitch"] = float(pitch)
        live.require().call("setView", params)
        return dict(params)

    @tool()
    def live_fly_to(
        lng: float | None = None,
        lat: float | None = None,
        zoom: float | None = None,
        bearing: float | None = None,
        pitch: float | None = None,
        duration: float | None = None,
    ) -> dict[str, Any]:
        """Animate the camera of the map open in GeoLibre Desktop.

        Args:
            lng: Longitude. Pass it together with ``lat``.
            lat: Latitude. Pass it together with ``lng``.
            zoom: Zoom level. ``0`` is the world, about ``14`` is a city.
            bearing: Optional camera bearing in degrees.
            pitch: Optional camera pitch in degrees.
            duration: Optional animation duration in milliseconds.

        Returns:
            The camera fields that were sent.
        """
        if (lng is None) != (lat is None):
            raise ValueError("Pass both lng and lat, or neither.")
        params: dict[str, Any] = {}
        if lng is not None and lat is not None:
            params["center"] = [float(lng), float(lat)]
        if zoom is not None:
            params["zoom"] = float(zoom)
        if bearing is not None:
            params["bearing"] = float(bearing)
        if pitch is not None:
            params["pitch"] = float(pitch)
        if duration is not None:
            params["duration"] = float(duration)
        if not params:
            raise ValueError("Pass a center, a zoom, or another camera field.")
        live.require().call("flyTo", params)
        result: dict[str, Any] = {"center": params.get("center"), "zoom": zoom}
        if bearing is not None:
            result["bearing"] = params["bearing"]
        if pitch is not None:
            result["pitch"] = params["pitch"]
        if duration is not None:
            result["duration"] = params["duration"]
        return result

    @tool()
    def live_fit_bounds(bounds: list[float]) -> dict[str, Any]:
        """Fit the open map to ``[west, south, east, north]`` in degrees.

        Args:
            bounds: West, south, east, north.

        Returns:
            The bounds that were sent.
        """
        if len(bounds) != 4:
            raise ValueError("bounds must be [west, south, east, north].")
        sent = [float(value) for value in bounds]
        live.require().call("fitBounds", {"bounds": sent})
        return {"bounds": sent}

    @tool()
    def live_zoom_to_layer(layer_id: str) -> dict[str, Any]:
        """Fit the open map to one layer already on it.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            The layer id that was framed.
        """
        live.require().call("zoomToLayer", {"layerId": layer_id})
        return {"layerId": layer_id}

    @tool()
    def live_set_basemap(basemap: str) -> dict[str, Any]:
        """Switch the basemap of the map open in GeoLibre Desktop.

        Args:
            basemap: A catalog name (``liberty``, ``bright``, ``positron``,
                ``dark``, ``fiord``) or an ``http(s)`` MapLibre style URL.

        Returns:
            The style URL applied.
        """
        from ..basemaps import resolve_basemap

        url = resolve_basemap(basemap)
        live.require().call("setBasemap", {"url": url})
        return {"basemap": url}

    def add_live_geojson_layer(
        name: str,
        collection: dict[str, Any],
        style: dict[str, Any] | None = None,
    ) -> str:
        """Send an ``addGeoJsonLayer`` relay call and validate the returned layer id.

        Args:
            name: The layer's display name.
            collection: A GeoJSON FeatureCollection dict.
            style: Optional style overrides.

        Returns:
            The non-empty layer id returned by GeoLibre Desktop.
        """
        layer_id = live.require().call(
            "addGeoJsonLayer",
            {"name": name, "geojson": collection, "style": dict(style or {})},
        )
        if not isinstance(layer_id, str) or not layer_id:
            raise ValueError(f"GeoLibre returned an unexpected layer id: {layer_id!r}")
        return layer_id

    @tool()
    def live_add_geojson(
        data: Any,
        name: str = "GeoJSON",
        style: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add GeoJSON to the map open in GeoLibre Desktop.

        A local path is confined to the MCP workspace, the same way
        ``add_geojson_layer`` confines one. The layer is on the open map only
        until the user saves the project in the app.

        Args:
            data: A FeatureCollection, a JSON string, a workspace path, or an
                ``http(s)`` URL of public GeoJSON.
            name: The layer's display name.
            style: Style overrides such as ``fillColor`` and ``strokeColor``.

        Returns:
            The new layer id and name.
        """
        collection, _source = load_geojson(data)
        layer_id = add_live_geojson_layer(name, collection, style)
        return {"layerId": layer_id, "layerName": name}

    @tool()
    def live_add_tile_layer(
        url: str,
        name: str = "Tile layer",
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add a raster XYZ tile layer to the map open in GeoLibre Desktop.

        Args:
            url: ``http(s)`` tile URL template containing ``{z}/{x}/{y}``.
            name: The layer's display name.
            options: Optional tile layer options (``tileSize``, ``attribution``,
                ``opacity``, ``minZoom``, ``maxZoom``, ``beforeLayerId``).

        Returns:
            The new layer id and name.
        """
        trimmed = str(url).strip()
        if not trimmed.startswith(("http://", "https://")):
            raise ValueError("url must be an http(s) URL.")
        params: dict[str, Any] = {"url": trimmed, "name": name}
        if options is not None:
            params["options"] = dict(options)
        layer_id = live.require().call("addTileLayer", params)
        if not isinstance(layer_id, str) or not layer_id:
            raise ValueError(f"GeoLibre returned an unexpected layer id: {layer_id!r}")
        return {"layerId": layer_id, "layerName": name}

    @tool()
    def live_add_cog(
        url: str,
        name: str = "COG",
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add a remote Cloud Optimized GeoTIFF (COG) to the open map.

        Args:
            url: Public ``http(s)`` URL of the COG.
            name: The layer's display name.
            options: Optional raster options (``colormap``, ``rescaleMin``,
                ``rescaleMax``, ``nodata``, ``opacity``, ``beforeLayerId``,
                ``zoomTo``).

        Returns:
            The new layer id and name.
        """
        trimmed = str(url).strip()
        if not trimmed.startswith(("http://", "https://")):
            raise ValueError("url must be an http(s) URL.")
        params: dict[str, Any] = {"url": trimmed, "name": name}
        if options is not None:
            params["options"] = dict(options)
        layer_id = live.require().call("addCogLayer", params)
        if not isinstance(layer_id, str) or not layer_id:
            raise ValueError(f"GeoLibre returned an unexpected layer id: {layer_id!r}")
        return {"layerId": layer_id, "layerName": name}

    @tool()
    def live_add_raster(
        source: str,
        name: str | None = None,
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add a local GeoTIFF or remote COG raster to the open map.

        An ``http(s)`` URL is loaded via ``addCogLayer``; a local path confined
        to the MCP workspace (up to 5 MiB, so base64 encoding stays inside the
        relay's 8 MiB command budget) is sent via ``addRasterBytes``.

        Args:
            source: Public ``http(s)`` COG URL or workspace path to a
                ``.tif``/``.tiff``/``.geotiff`` file.
            name: Optional display name (defaults to the file stem or ``"Raster"``).
            options: Optional raster options (``colormap``, ``rescaleMin``,
                ``rescaleMax``, ``nodata``, ``opacity``, ``beforeLayerId``,
                ``zoomTo``).

        Returns:
            The new layer id and name.
        """
        trimmed = str(source).strip()
        if trimmed.startswith(("http://", "https://")):
            return live_add_cog(trimmed, name=name or "COG", options=options)
        local = workspace.resolve(trimmed, must_exist=True)
        if local.suffix.lower() not in (".tif", ".tiff", ".geotiff"):
            raise ValueError("Local raster must be a .tif, .tiff, or .geotiff file.")
        # Relay._exchange caps serialized JSON commands at 8 MiB; 5 MiB raw
        # expands to ~6.67 MiB base64, leaving comfortable headroom.
        max_bytes = 5 * 1024 * 1024
        size = local.stat().st_size
        if size > max_bytes:
            raise ValueError(
                f"Raster file exceeds the 5 MiB live upload limit ({size} bytes); "
                "host it as a COG URL and pass the URL instead."
            )
        encoded = base64.b64encode(local.read_bytes()).decode("ascii")
        layer_name = name or local.stem or "Raster"
        params: dict[str, Any] = {"name": layer_name, "data": encoded}
        if options is not None:
            params["options"] = dict(options)
        layer_id = live.require().call("addRasterBytes", params)
        if not isinstance(layer_id, str) or not layer_id:
            raise ValueError(f"GeoLibre returned an unexpected layer id: {layer_id!r}")
        return {"layerId": layer_id, "layerName": layer_name}

    @tool()
    def live_add_marker(
        lng: float,
        lat: float,
        name: str = "Marker",
        properties: dict[str, Any] | None = None,
        style: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add a single point marker layer to the map open in GeoLibre Desktop.

        Args:
            lng: Point longitude.
            lat: Point latitude.
            name: The layer's display name.
            properties: Optional feature properties dict.
            style: Optional style overrides such as ``fillColor`` and ``pointRadius``.

        Returns:
            The new layer id and name.
        """
        collection = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": dict(properties or {}),
                    "geometry": {"type": "Point", "coordinates": [float(lng), float(lat)]},
                }
            ],
        }
        layer_id = add_live_geojson_layer(name, collection, style)
        return {"layerId": layer_id, "layerName": name}

    @tool()
    def live_add_markers(
        points: list[Any],
        name: str = "Markers",
        style: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add multiple point markers as a layer on the map open in GeoLibre Desktop.

        Args:
            points: A non-empty list of ``[lng, lat]`` coordinate pairs or dicts
                carrying ``lng``/``lat`` (or ``lon``/``longitude``/``latitude``);
                any extra keys on a dict become feature properties.
            name: The layer's display name.
            style: Optional style overrides such as ``fillColor`` and ``pointRadius``.

        Returns:
            The new layer id, name, and feature count.
        """
        if not points:
            raise ValueError("points must not be empty.")
        features: list[dict[str, Any]] = []
        for point in points:
            if isinstance(point, dict):
                lng = point.get("lng", point.get("lon", point.get("longitude")))
                lat = point.get("lat", point.get("latitude"))
                if lng is None or lat is None:
                    raise ValueError("Point dict needs lng/lat (or lon/longitude, latitude).")
                props = {
                    key: val
                    for key, val in point.items()
                    if key not in {"lng", "lon", "longitude", "lat", "latitude"}
                }
                features.append(
                    {
                        "type": "Feature",
                        "properties": props,
                        "geometry": {"type": "Point", "coordinates": [float(lng), float(lat)]},
                    }
                )
            elif isinstance(point, (list, tuple)) and len(point) >= 2:
                features.append(
                    {
                        "type": "Feature",
                        "properties": {},
                        "geometry": {
                            "type": "Point",
                            "coordinates": [float(point[0]), float(point[1])],
                        },
                    }
                )
            else:
                raise ValueError(f"Each point must be [lng, lat] or a dict, got {point!r}")
        collection = {"type": "FeatureCollection", "features": features}
        layer_id = add_live_geojson_layer(name, collection, style)
        return {"layerId": layer_id, "layerName": name, "count": len(features)}

    @tool()
    def live_get_layer_features(layer_id: str) -> list[dict[str, Any]]:
        """Return the GeoJSON features of a vector layer on the open map.

        Reads the live store in GeoLibre Desktop, including features added or
        edited in the session. Tiled or remote service layers return an empty
        list; use ``live_identify`` for those.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            A list of GeoJSON Feature dicts.
        """
        value = live.require().call("getLayerFeatures", {"layerId": layer_id})
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected feature list: {value!r}")
        return value

    @tool()
    def live_get_selected_features() -> list[dict[str, Any]]:
        """Return the GeoJSON features currently selected in GeoLibre Desktop.

        Returns:
            A list of zero or more selected GeoJSON Feature dicts.
        """
        value = live.require().call("getSelectedFeatures")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected feature list: {value!r}")
        return value

    @tool()
    def live_get_drawn_features() -> list[dict[str, Any]]:
        """Return the GeoJSON features drawn with the Geo Editor in GeoLibre Desktop.

        Gathers features from the app's Sketches layers so an agent can inspect
        regions of interest sketched by the user on the live map.

        Returns:
            A list of drawn GeoJSON Feature dicts.
        """
        value = live.require().call("getDrawnFeatures")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected feature list: {value!r}")
        return value

    @tool()
    def live_identify(lng: float, lat: float, layer_id: str | None = None) -> list[dict[str, Any]]:
        """Query rendered features at ``(lng, lat)`` on the open map.

        Args:
            lng: Query point longitude.
            lat: Query point latitude.
            layer_id: Optional layer id from ``live_list_layers`` to restrict
                the query to one layer.

        Returns:
            One dict per matched feature (topmost first).
        """
        params: dict[str, Any] = {"lngLat": [float(lng), float(lat)]}
        if layer_id is not None:
            params["layerId"] = layer_id
        value = live.require().call("identify", params)
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected identify result: {value!r}")
        return value

    @tool()
    def live_set_identify(layer_id: str | list[str] | None = None) -> dict[str, Any]:
        """Set or clear the click-to-identify target on the open map.

        Args:
            layer_id: A layer id from ``live_list_layers``, a list of layer
                ids, ``"all"`` for every visible queryable layer, or ``None``
                to turn click-identify off. An empty string is rejected.

        Returns:
            The active ``layerId`` target (or ``None`` when disabled).
        """
        value = live.require().call("setIdentify", {"layerId": layer_id})
        return {"layerId": value}

    @tool()
    def live_get_identify() -> dict[str, Any]:
        """Return the active click-to-identify target on the open map.

        Returns:
            A dict with ``layerId`` (a layer id, a list of layer ids,
            ``"all"``, or ``None``).
        """
        value = live.require().call("getIdentify")
        return {"layerId": value}

    @tool()
    def live_set_control_visible(
        control: str,
        visible: bool = True,
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Show or hide a built-in map control or panel in GeoLibre Desktop.

        Args:
            control: Map control or panel name. Map controls are
                ``"navigation"``, ``"fullscreen"``, ``"compass"``,
                ``"geolocate"``, ``"globe"``, ``"scale"``, ``"attribution"``,
                and ``"logo"``. Panels are ``"bookmark"``, ``"search"``,
                ``"measure"``, ``"minimap"``, and ``"print"``. Terrain and
                other names are rejected.
            visible: Whether the control or panel should be shown.
            options: Optional configuration object (supported by ``"measure"``
                and ``"minimap"``).

        Returns:
            The control name and visibility state that were applied.
        """
        params: dict[str, Any] = {"control": control, "visible": bool(visible)}
        if options is not None:
            params["options"] = dict(options)
        live.require().call("setControlVisible", params)
        return {"control": control, "visible": bool(visible)}

    @tool()
    def live_set_visibility(layer_id: str, visible: bool) -> dict[str, Any]:
        """Show or hide a layer on the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.
            visible: Whether the layer is shown.

        Returns:
            The layer id and the visibility that was sent.
        """
        live.require().call("setVisibility", {"layerId": layer_id, "visible": bool(visible)})
        return {"layerId": layer_id, "visible": bool(visible)}

    @tool()
    def live_set_opacity(layer_id: str, opacity: float) -> dict[str, Any]:
        """Set a layer's opacity on the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.
            opacity: A number from 0 (transparent) to 1 (opaque).

        Returns:
            The layer id and the opacity that was sent.
        """
        opacity = float(opacity)
        if not 0 <= opacity <= 1:
            raise ValueError(f"opacity must be between 0 and 1, got {opacity}")
        live.require().call("setOpacity", {"layerId": layer_id, "opacity": opacity})
        return {"layerId": layer_id, "opacity": opacity}

    @tool()
    def live_set_style(layer_id: str, style: dict[str, Any]) -> dict[str, Any]:
        """Update a layer's style on the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.
            style: Style keys such as ``fillColor`` and ``strokeWidth``.

        Returns:
            The layer id and the style that was sent.
        """
        live.require().call("setStyle", {"layerId": layer_id, "style": dict(style)})
        return {"layerId": layer_id, "style": dict(style)}

    @tool()
    def live_set_labels(
        layer_id: str,
        field: str | None = None,
        expression: list[Any] | str | None = None,
        enabled: bool | None = None,
        placement: str | None = None,
        size: float | None = None,
        color: str | None = None,
        halo_color: str | None = None,
        halo_width: float | None = None,
        min_zoom: float | None = None,
        max_zoom: float | None = None,
        allow_overlap: bool | None = None,
        anchor: str | None = None,
        options: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Configure labels on a vector layer on the open map.

        Only the fields you pass are updated; omitted properties keep their
        current values in GeoLibre Desktop.

        Args:
            layer_id: The layer id from ``live_list_layers``.
            field: Property whose value becomes the label text.
            expression: MapLibre expression for label text (overrides ``field``).
            enabled: Show or hide labels; defaults to ``True`` when setting
                ``field`` or ``expression``.
            placement: ``point`` or ``line``.
            size: Text size in pixels.
            color: Text color (CSS).
            halo_color: Halo color behind text.
            halo_width: Halo width in pixels.
            min_zoom: Minimum zoom (0-24).
            max_zoom: Maximum zoom (0-24).
            allow_overlap: Allow overlapping labels.
            anchor: Text anchor position.
            options: Additional label options accepted by ``set_labels``.

        Returns:
            The layer id and label patch applied.
        """
        named = {
            "placement": placement,
            "size": size,
            "color": color,
            "halo_color": halo_color,
            "halo_width": halo_width,
            "min_zoom": min_zoom,
            "max_zoom": max_zoom,
            "allow_overlap": allow_overlap,
            "anchor": anchor,
        }
        extra = dict(options or {})
        clash = sorted(set(extra) & ({"field", "expression", "enabled"} | set(named)))
        if clash:
            raise ValueError(f"pass {clash} as arguments, not inside options")
        # When restyling an already-labeled layer (no field/expression supplied),
        # seed a sentinel base so label_style validates the supplied options
        # without requiring the caller to restate the existing field.
        validation_base = (
            {"field": "__existing__", "enabled": True}
            if field is None and expression is None
            else None
        )
        validated = _project.label_style(
            field,
            expression=expression,
            enabled=enabled,
            base=validation_base,
            **named,
            **extra,
        )
        key_map = {
            "placement": "placement",
            "size": "size",
            "color": "color",
            "halo_color": "haloColor",
            "halo_width": "haloWidth",
            "min_zoom": "minZoom",
            "max_zoom": "maxZoom",
            "allow_overlap": "allowOverlap",
            "anchor": "anchor",
            "offset_x": "offsetX",
            "offset_y": "offsetY",
            "rotation": "rotation",
            "max_width": "maxWidth",
            "transform": "transform",
            "number_format": "numberFormatEnabled",
            "number_decimals": "numberDecimals",
            "number_locale": "numberLocale",
            "dedupe": "dedupe",
            "line_gap": "lineGap",
            "line_gap_padding": "lineGapPadding",
            "line_spacing": "lineSpacing",
            "one_per_polygon": "onePerPolygon",
            "size_expression": "sizeExpression",
            "color_expression": "colorExpression",
            "opacity_expression": "opacityExpression",
            "visibility_expression": "visibilityExpression",
            "priority_expression": "priorityExpression",
        }
        patch: dict[str, Any] = {}
        if field is not None:
            patch["field"] = validated["field"]
        if expression is not None:
            patch["expression"] = validated["expression"]
        if enabled is not None or field is not None or expression is not None:
            patch["enabled"] = validated["enabled"]
        for py_key, val in {**named, **extra}.items():
            if val is not None and py_key in key_map:
                ts_key = key_map[py_key]
                patch[ts_key] = validated[ts_key]
        result = live.require().call("setLabels", {"layerId": layer_id, "labels": patch})
        return {"layerId": layer_id, "labels": result if isinstance(result, dict) else patch}

    @tool()
    def live_set_filter(
        layer_id: str,
        expression: list[Any] | str | None = None,
    ) -> dict[str, Any]:
        """Set or clear a feature filter expression on a layer on the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.
            expression: Boolean MapLibre expression array (or JSON string), or
                ``None``/``[]`` to clear the filter.

        Returns:
            The layer id and applied filter expression (or ``None``).
        """
        if expression is None or expression == [] or expression == "":
            normalized: list[Any] | None = None
        else:
            normalized = _project.filter_expression(expression)
        live.require().call("setFilter", {"layerId": layer_id, "expression": normalized})
        return {"layerId": layer_id, "expression": normalized}

    @tool()
    def live_set_renderer(renderer: str) -> dict[str, Any]:
        """Switch the primary map renderer on the open map.

        Args:
            renderer: One of ``"maplibre"``, ``"cesium"``, ``"mapbox"``, or
                ``"arcgis"``.

        Returns:
            The active renderer name.
        """
        if renderer not in {"maplibre", "cesium", "mapbox", "arcgis"}:
            raise ValueError(
                f"renderer must be 'maplibre', 'cesium', 'mapbox', or 'arcgis', got {renderer!r}"
            )
        live.require().call("setRenderer", {"renderer": renderer})
        return {"renderer": renderer}

    @tool()
    def live_remove_layer(layer_id: str) -> dict[str, Any]:
        """Remove a layer from the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            The layer id that was removed.
        """
        live.require().call("removeLayer", {"layerId": layer_id})
        return {"layerId": layer_id}

    @tool()
    def live_list_algorithms(query: str | None = None) -> list[dict[str, Any]]:
        """List the processing algorithms the open GeoLibre Desktop can run.

        The catalog lives in the app (buffer, clip, dissolve, centroids, ...),
        so this needs the live relay. Pass `query` to narrow a long list.

        Args:
            query: Case-insensitive text matched against each algorithm's id,
                name, group, and description.

        Returns:
            One dict per algorithm with `id`, `name`, `group`, `description`,
            and `parameters` (each parameter's id, type, and default), the
            shape `live_run_algorithm` expects.
        """
        value = live.require().call("listAlgorithms")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected algorithm list: {value!r}")
        if query:
            needle = query.casefold()
            value = [
                algorithm
                for algorithm in value
                if isinstance(algorithm, dict)
                and any(
                    needle in str(algorithm.get(key, "")).casefold()
                    for key in ("id", "name", "group", "description")
                )
            ]
        return value

    @tool()
    def live_run_algorithm(
        algorithm_id: str,
        parameters: dict[str, Any] | None = None,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        """Run a processing algorithm on the map open in GeoLibre Desktop.

        Result layers are added to the open map, and the run is recorded in
        the app's Processing History. Layer parameters take a layer id from
        `live_list_layers`. The call waits up to 30 minutes for the result by
        default. A run that outlasts the wait keeps going in the app and the
        tool reports that it did not finish in time, so check
        `live_list_layers` before retrying.

        Args:
            algorithm_id: An id from `live_list_algorithms` (e.g. `buffer`).
            parameters: The algorithm's parameters, keyed by parameter id.
            timeout_seconds: How long to wait for the result (0.5 s to 4 h).
                Omit for the 30 minute default.

        Returns:
            The algorithm's `logs` and the `resultLayerIds` it added.
        """
        value = live.require().call(
            "runAlgorithm",
            {"id": algorithm_id, "params": dict(parameters or {})},
            timeout=timeout_seconds,
        )
        if not isinstance(value, dict):
            raise ValueError(f"GeoLibre returned an unexpected run result: {value!r}")
        return value

    @tool()
    def live_list_whitebox_tools(query: str | None = None) -> list[dict[str, Any]]:
        """List the bundled Whitebox/WASM tools the open GeoLibre Desktop can run.

        Args:
            query: Case-insensitive text matched against each tool's id, name,
                category, and description.

        Returns:
            One dict per Whitebox tool with ``id``, ``name``, ``category``,
            ``description``, and ``parameters``.
        """
        value = live.require().call("listWhiteboxTools")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected Whitebox tool list: {value!r}")
        if query:
            needle = query.casefold()
            value = [
                item
                for item in value
                if isinstance(item, dict)
                and any(
                    needle in str(item.get(key, "")).casefold()
                    for key in ("id", "name", "category", "description")
                )
            ]
        return value

    @tool()
    def live_run_whitebox_tool(
        tool_id: str,
        parameters: dict[str, Any] | None = None,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        """Run a bundled Whitebox/WASM tool on the map open in GeoLibre Desktop.

        Vector and raster outputs are added to the open map automatically.
        Input-layer parameters take a layer id from ``live_list_layers``. The
        call waits up to 30 minutes by default; a longer run keeps going in
        the app and is reported as not finished in time.

        Args:
            tool_id: An id from ``live_list_whitebox_tools`` (e.g. ``"slope"``).
            parameters: The tool's parameters, keyed by parameter name.
            timeout_seconds: How long to wait for the result (0.5 s to 4 h).
                Omit for the 30 minute default.

        Returns:
            The tool's ``logs`` and the ``resultLayerIds`` it added.
        """
        value = live.require().call(
            "runWhiteboxTool",
            {"id": str(tool_id), "params": dict(parameters or {})},
            timeout=timeout_seconds,
        )
        if not isinstance(value, dict):
            raise ValueError(f"GeoLibre returned an unexpected Whitebox run result: {value!r}")
        return value

    @tool()
    def live_run_model_builder(
        graph: dict[str, Any], timeout_seconds: float | None = None
    ) -> dict[str, Any]:
        """Run a Model Builder graph on the map open in GeoLibre Desktop.

        The call waits up to an hour by default; a longer run keeps going in
        the app and is reported as not finished in time.

        Args:
            graph: A serialized GeoLibre Model Builder graph dict containing
                ``nodes`` and ``edges``.
            timeout_seconds: How long to wait for the result (0.5 s to 4 h).
                Omit for the one hour default.

        Returns:
            A dict with ``outputLayerIds`` added to the open map.
        """
        if not isinstance(graph, dict) or not graph:
            raise ValueError("graph must be a non-empty Model Builder graph dict.")
        value = live.require().call(
            "runModelBuilder", {"graph": dict(graph)}, timeout=timeout_seconds
        )
        if not isinstance(value, dict):
            raise ValueError(f"GeoLibre returned an unexpected Model Builder result: {value!r}")
        return value

    @tool()
    def live_to_image(out_path: str | None = None, overwrite: bool = False) -> dict[str, Any]:
        """Capture the current view of the open GeoLibre Desktop map as a PNG.

        Args:
            out_path: Optional workspace path ending in ``.png`` to write the
                captured image to. When omitted, returns the PNG data URL.
            overwrite: Replace ``out_path`` if it already exists.

        Returns:
            ``{"path", "bytes"}`` when written to ``out_path``, or
            ``{"dataUrl", "bytes"}`` when ``out_path`` is omitted.
        """
        destination = (
            workspace.resolve_output(out_path, suffixes=IMAGE_SUFFIXES, overwrite=overwrite)
            if out_path is not None
            else None
        )
        data_url = live.require().call("toImage")
        header, sep, encoded = str(data_url).partition(",")
        if header != "data:image/png;base64" or not sep or not encoded:
            raise ValueError(f"GeoLibre returned an unexpected image data URL: {data_url!r}")
        png = base64.b64decode(encoded)
        if destination is not None:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(png)
            return {"path": str(destination), "bytes": len(png)}
        return {"dataUrl": str(data_url), "bytes": len(png)}

    return server


def main(argv: list[str] | None = None) -> int:
    """Run the MCP server over stdio.

    Args:
        argv: Command-line arguments; ``sys.argv[1:]`` when omitted.

    Returns:
        A process exit code.
    """
    parser = argparse.ArgumentParser(
        prog="geolibre-mcp",
        description="MCP server that authors GeoLibre (.geolibre.json) projects.",
    )
    parser.add_argument(
        "--root",
        action="append",
        metavar="DIR",
        help=(
            "A directory the server may read and write within. Repeatable. "
            "Defaults to $GEOLIBRE_MCP_ROOTS, then the current directory."
        ),
    )
    parser.add_argument(
        "--transport",
        default="stdio",
        choices=("stdio", "streamable-http", "sse"),
        help="MCP transport (default: stdio, what desktop clients spawn).",
    )
    args = parser.parse_args(argv)

    try:
        workspace = Workspace(args.root)
        server = build_server(workspace)
    except ValueError as exc:
        # stdout carries the protocol on stdio, so diagnostics go to stderr.
        print(f"geolibre-mcp: {exc}", file=sys.stderr)
        return 2
    print(
        f"geolibre-mcp {__version__} serving {os.pathsep.join(str(r) for r in workspace.roots)}",
        file=sys.stderr,
    )
    server.run(transport=args.transport)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
