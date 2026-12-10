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
import functools
import hashlib
import inspect
import json
import math
import os
import sys
import tempfile
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable, Iterator

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ResourceError, ToolError
from mcp.types import CallToolResult, ImageContent, ToolAnnotations

from .. import __version__, authoring
from .. import project as _project
from ..cli import convert as _cli_convert
from ..cli import diff as _cli_diff
from ..cli import render as _cli_render
from ..cli import validate as _cli_validate
from ..geolibre import render_project_html
from ..legends import builtin_legend_names
from ._helpers import (
    SHOW_MAP_HTML as SHOW_MAP_HTML,
)
from ._helpers import (
    _build_layer,
    _require_project,
    _summarize,
)
from ._helpers import (
    _preview_style_mode as _preview_style_mode,
)
from ._live_tools import (
    PLUGIN_ACTIVATION_TIMEOUT_SECONDS as PLUGIN_ACTIVATION_TIMEOUT_SECONDS,
)
from ._live_tools import (
    PLUGIN_TOOL_TIMEOUT_SECONDS as PLUGIN_TOOL_TIMEOUT_SECONDS,
)
from ._live_tools import register_live_tools
from ._preview_tools import register_preview_tools
from .network import PreviewSessions
from .workspace import (
    DATASET_SUFFIXES,
    EXPORT_SUFFIXES,
    PROJECT_SUFFIXES,
    RENDER_SUFFIXES,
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


#: The ``ToolAnnotations`` each kind of tool sends, as ``(readOnlyHint,
#: destructiveHint, idempotentHint)``. Clients use them to run a read without
#: asking and to confirm a destructive call first. All four hints go out on every
#: tool, because a client reads a missing one as the protocol's most cautious
#: default: destructive, not idempotent, open-world.
#:
#: - ``read`` changes nothing.
#: - ``add`` writes something new (a layer, a legend, a chapter) and leaves what
#:   is there alone. The same call again adds another.
#: - ``update`` sets or resets display and layout settings (camera, basemap,
#:   style, labels, popups, filters, print layout, visibility, order) to the
#:   values given. User data and stored content are not deleted, and the same
#:   call again changes nothing.
#: - ``destructive`` can delete something the user made (a layer, chapter,
#:   bookmark, group, widget, model or parameter), replace or clear stored
#:   content wholesale (a plugin's saved state, layer metadata, point cloud
#:   labels or classes, the app parameters), overwrite an existing file, or run
#:   code the server cannot vouch for. Not marked idempotent, the protocol's
#:   default: several of these take a name or an index, so the same call again
#:   can remove the next match.
TOOL_KINDS: dict[str, tuple[bool, bool, bool]] = {
    "read": (True, False, True),
    "add": (False, False, False),
    "update": (False, False, True),
    "destructive": (False, True, False),
}


def _tool_annotations(kind: str, open_world: bool, idempotent: bool | None) -> ToolAnnotations:
    """Build the hints a tool of *kind* sends to clients.

    Args:
        kind: A key of :data:`TOOL_KINDS`.
        open_world: Whether a call reaches the network.
        idempotent: Replaces the kind's ``idempotentHint`` when not None.

    Returns:
        Annotations with every hint set.

    Raises:
        ValueError: If *kind* is not one of :data:`TOOL_KINDS`.
    """
    if kind not in TOOL_KINDS:
        raise ValueError(f"unknown tool kind {kind!r}; expected one of {sorted(TOOL_KINDS)}")
    read_only, destructive, kind_idempotent = TOOL_KINDS[kind]
    return ToolAnnotations(
        read_only_hint=read_only,
        destructive_hint=destructive,
        idempotent_hint=kind_idempotent if idempotent is None else idempotent,
        open_world_hint=open_world,
    )


_WGS84_CRS_ALIASES = frozenset(
    {
        "epsg:4326",
        "crs84",
        "ogc:crs84",
        "urn:ogc:def:crs:ogc:1.3:crs84",
        "urn:ogc:def:crs:epsg::4326",
        "urn:ogc:def:crs:epsg:6.6:4326",
    }
)


def _reject_vrt_file(file: Path) -> None:
    """Reject GDAL/OGR VRT files by suffix or XML root element before GDAL opens them."""
    if file.suffix.lower() == ".vrt":
        raise ValueError(
            "VRT files are not allowed because they can reference external paths or remote URLs."
        )
    try:
        with file.open("rb") as head_fh:
            head_bytes = head_fh.read(4096).lower()
    except OSError:
        return
    if b"<vrtdataset" in head_bytes or b"<ogrvrtdatasource" in head_bytes:
        raise ValueError(
            "VRT datasets are not allowed because they can reference external paths or remote URLs."
        )


def _geojson_declared_crs(fc: dict[str, Any]) -> str | None:
    """Extract an optional legacy GeoJSON ``crs`` name string if declared."""
    raw = fc.get("crs")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    if isinstance(raw, dict):
        props = raw.get("properties")
        if isinstance(props, dict):
            name = props.get("name") or props.get("code")
            if isinstance(name, str) and name.strip():
                return name.strip()
    return None


def _is_wgs84_crs(crs: str) -> bool:
    return crs.strip().lower() in _WGS84_CRS_ALIASES


def _bound_field_name(raw_name: Any, *, max_len: int = 128) -> tuple[str, bool]:
    """Return a bounded field name preserving uniqueness via a short hash suffix."""
    text = str(raw_name)
    if len(text) <= max_len:
        return text, False
    digest = hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:8]
    prefix_len = max(1, max_len - len(digest) - 4)
    return f"{text[:prefix_len]}...#{digest}", True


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

    def tool(
        *,
        kind: str,
        open_world: bool = False,
        idempotent: bool | None = None,
        **kwargs: Any,
    ) -> Callable[[Callable[..., Any]], Any]:
        """Register a tool with its hints, restating its anticipated failures.

        Stands in for ``@server.tool()`` on every tool below, so none of them can
        be registered without :func:`_reports_its_errors` or without saying what
        a call does. A bare ``@server.tool()`` would silently mask that tool's
        validation messages, and leave clients to assume the worst of it.

        Args:
            kind: What a call does, one of :data:`TOOL_KINDS`. Required, so a
                new tool has to be classified to register at all.
            open_world: Whether any call to the tool can reach the network: it
                fetches a URL itself, has the desktop load one, or runs plugin
                code that may. Storing a URL in a project for the app to load
                later does not.
            idempotent: Overrides the kind's ``idempotentHint`` for a tool it
                does not hold for, such as one whose target is matched by index
                or by name.
            **kwargs: Forwarded to :meth:`MCPServer.tool` unchanged, except
                ``annotations``, which only ``kind`` and ``open_world`` set.

        Returns:
            The decorator to apply to the tool function.

        Raises:
            TypeError: If ``annotations`` is passed directly.
            ValueError: If ``kind`` is unknown.
        """
        if "annotations" in kwargs:
            raise TypeError("pass kind= and open_world= instead of annotations=")
        register = server.tool(
            annotations=_tool_annotations(kind, open_world, idempotent), **kwargs
        )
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

    # overwrite=True replaces an existing project.
    @tool(kind="destructive")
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

    @tool(kind="read")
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

    @tool(kind="read")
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

    # Fetches `data` when it is a URL.
    @tool(kind="add", open_world=True)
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

    # Fetches `data` when it is a URL.
    @tool(kind="add", open_world=True)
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

    @tool(kind="add")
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

    @tool(kind="add")
    def add_vector_file(
        path: str,
        name: str,
        input_file: str,
        data_format: str | None = None,
        source_layer: str | None = None,
        lon_field: str | None = None,
        lat_field: str | None = None,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Load a local vector file from the workspace into a project as an inline GeoJSON layer.

        Supports GeoJSON, NDJSON/GeoJSONL, CSV/TSV (lon/lat or WKT), Shapefile,
        GeoPackage, GeoParquet, FlatGeobuf, and KML. Reprojects to EPSG:4326 and
        enforces the 50 MB inlined GeoJSON cap.

        Args:
            path: Path to the ``.geolibre.json`` file.
            name: The new layer's display name.
            input_file: Path to the local vector file inside the workspace.
            data_format: Optional format override (e.g. ``"geojson"``,
                ``"csv"``, ``"geoparquet"``, ``"flatgeobuf"``, ``"gpkg"``,
                ``"shapefile"``, ``"kml"``).
            source_layer: Optional layer name for multi-layer containers such as
                GeoPackage.
            lon_field: Optional longitude column name for CSV/TSV inputs.
            lat_field: Optional latitude column name for CSV/TSV inputs.
            style: Style overrides merged into the layer's default style.
            index: Draw-order position; appended on top when omitted.

        Returns:
            Project summary including the new ``layerId``, ``layerName``, and
            ``featureCount``.
        """
        with edit(path) as (file, project):
            src = workspace.resolve(input_file, must_exist=True)
            _reject_vrt_file(src)
            if src.stat().st_size > authoring.MAX_PROJECT_BYTES:
                raise ValueError(f"Vector file exceeds the 256 MB read limit: {src.name}")
            fmt_hint = (data_format or "").strip().lower()
            suffix = src.suffix.lower()
            pure_python_fmts = {
                "geojson": "geojson",
                "json": "geojson",
                "ndjson": "ndjson",
                "geojsonl": "ndjson",
                "csv": "csv",
                "tsv": "tsv",
            }
            if fmt_hint in pure_python_fmts or (
                not fmt_hint
                and suffix in (".geojson", ".json", ".ndjson", ".geojsonl", ".csv", ".tsv")
            ):
                detected = pure_python_fmts.get(fmt_hint) or _cli_convert._detect_format(src)
                if detected == "geojson" and src.stat().st_size > _project._MAX_GEOJSON_BYTES:
                    raise ValueError(
                        f"Vector file exceeds the 50 MB GeoJSON size limit: {src.name}"
                    )
                collection = _cli_convert._read_feature_collection(
                    src,
                    detected,
                    lon_field=lon_field,
                    lat_field=lat_field,
                    layer_name=source_layer,
                )
                declared_crs = _geojson_declared_crs(collection) if detected == "geojson" else None
                if declared_crs is not None and not _is_wgs84_crs(declared_crs):
                    try:
                        collection = authoring.read_local_vector(
                            src, data_format="geojson", source_layer=source_layer
                        )
                    except (ImportError, RuntimeError) as exc:
                        raise ValueError(
                            f"GeoJSON file {src.name} declares non-WGS84 CRS {declared_crs!r}, "
                            f"which requires GeoPandas for reprojection: {exc}"
                        ) from exc
                try:
                    encoded_size = len(
                        json.dumps(collection, allow_nan=False, separators=(",", ":")).encode(
                            "utf-8"
                        )
                    )
                except ValueError as exc:
                    raise ValueError(
                        f"Vector dataset {src.name} contains non-finite coordinates "
                        "or property values."
                    ) from exc
                if encoded_size > _project._MAX_GEOJSON_BYTES:
                    raise ValueError(
                        "Vector file exceeds the 50 MB GeoJSON size limit after conversion: "
                        f"{src.name}"
                    )
            else:
                try:
                    collection = authoring.read_local_vector(
                        src, data_format=data_format, source_layer=source_layer
                    )
                except (ImportError, RuntimeError) as exc:
                    raise ValueError(str(exc)) from exc
            layer = _build_layer(_project.geojson_layer, name, collection, style=style)
            layer_id = authoring.add_layer(project, layer, index=index)
        return _summarize(
            file,
            project,
            layerId=layer_id,
            layerName=layer.get("name"),
            featureCount=len(collection.get("features") or []),
        )

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    # tiled=True reads the service's cache metadata now.
    @tool(kind="add", open_world=True)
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

    # Reads the service's description and style now.
    @tool(kind="add", open_world=True)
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="read")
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

    # Replaces the class list; an empty list clears it.
    @tool(kind="destructive")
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

    # only_unclassified=False overwrites classes a user set.
    @tool(kind="destructive")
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

    # overwrite=True replaces the output file.
    @tool(kind="destructive")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    # By name, renaming can match another layer case-insensitively on repeat.
    @tool(kind="update", idempotent=False)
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

    @tool(kind="destructive")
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

    @tool(kind="add")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    # Resets a display setting: the app's default popup returns.
    @tool(kind="update")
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

    # merge=False replaces the layer's whole metadata block.
    @tool(kind="destructive")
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

    @tool(kind="update")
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

    @tool(kind="read")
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

    @tool(kind="update")
    def set_renderer(path: str, renderer: str, pane_id: str | None = None) -> dict[str, Any]:
        """Select maplibre, cesium, mapbox, or arcgis for the primary map or a secondary pane ID."""
        with edit(path) as (file, project):
            authoring.set_renderer(project, renderer, pane_id=pane_id)
        return _summarize(file, project, renderer=renderer, paneId=pane_id)

    @tool(kind="update")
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

    @tool(kind="update")
    def set_map_layout(
        path: str, rows: int, cols: int, view_kinds: list[str] | None = None, sync_view: bool = True
    ) -> dict[str, Any]:
        """Set a 1–4 row/column grid; view_kinds lists each pane renderer, primary first."""
        with edit(path) as (file, project):
            panes = authoring.set_map_layout(
                project, rows, cols, view_kinds=view_kinds, sync_view=sync_view
            )
        return _summarize(file, project, secondaryMapViews=panes)

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="add")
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

    @tool(kind="update")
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

    @tool(kind="add")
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

    # Sets the project's one swipe control rather than adding one.
    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    # Replaces or clears a plugin's saved state, such as point cloud labels.
    @tool(kind="destructive")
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
        safe_stored = dict(stored)
        if "state" in safe_stored:
            safe_stored["state"] = _project._redact_config(safe_stored["state"])
        return _summarize(file, project, plugin=safe_stored)

    # -- story map ------------------------------------------------------------

    @tool(kind="update")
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

    @tool(kind="add")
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

    @tool(kind="destructive")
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

    # By index, the same call moves whichever chapter is there next.
    @tool(kind="update", idempotent=False)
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

    @tool(kind="add")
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

    @tool(kind="destructive")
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

    @tool(kind="add")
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

    @tool(kind="update")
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

    @tool(kind="destructive")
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

    @tool(kind="add")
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

    @tool(kind="destructive")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    # overwrite=True replaces an existing page.
    @tool(kind="destructive")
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
        payload = html.encode("utf-8")
        authoring.write_bytes_atomic(destination, payload)
        return {
            "path": str(destination),
            "sourceProject": str(file),
            "bytes": len(payload),
        }

    # -- validation and headless rendering ------------------------------------

    @tool(kind="read")
    def validate_project(
        path: str,
        strict: bool = False,
        check_files: bool = False,
    ) -> dict[str, Any]:
        """Validate a GeoLibre project file and return structured diagnostics.

        Checks JSON structure, non-empty layer ids and types (not full JSON
        schema validation), inline GeoJSON FeatureCollection structure and
        finite WGS84 coordinates (not polygon closure or topology), ``derivedFrom``
        lineage dependencies and cycles (does not inspect SQL layers'
        ``derivation.upstreamLayerIds``), embedded credentials/secrets, and
        (when ``check_files=True``) local source files within the allowed
        workspace roots.

        Args:
            path: Path to the ``.geolibre.json`` file inside the workspace.
            strict: Treat warnings as validation failures.
            check_files: Verify local ``sourcePath`` references exist inside
                the configured workspace roots.

        Returns:
            Validation summary with ``valid``, ``passed``, ``layerCount``,
            ``featureCount``, ``errors``, and ``warnings``.
        """
        file = workspace.resolve(path, must_exist=True)
        report = _cli_validate.validate_project(
            file,
            strict=strict,
            check_files=check_files,
            allowed_roots=workspace.roots,
        )
        return {
            "path": str(file),
            "valid": report.passed,
            "passed": report.passed,
            "layerCount": report.layer_count,
            "featureCount": report.feature_count,
            "errors": [asdict(issue) for issue in report.errors],
            "warnings": [asdict(issue) for issue in report.warnings],
        }

    @tool(kind="read")
    def diff_projects(
        before_path: str,
        after_path: str,
        image_before: str | None = None,
        image_after: str | None = None,
        tolerance: float = 0.01,
    ) -> dict[str, Any]:
        """Compare two GeoLibre projects structurally and optionally compare rendered PNGs.

        Reports added, removed, and modified layers (with feature deltas and
        changed field names) plus top-level project field changes without
        exposing raw credential values.

        Args:
            before_path: Path to the baseline ``.geolibre.json`` project.
            after_path: Path to the updated ``.geolibre.json`` project.
            image_before: Optional baseline rendered PNG path inside the workspace.
            image_after: Optional updated rendered PNG path inside the workspace.
            tolerance: Maximum allowed changed-pixel ratio (0 to 1) for visual diff.

        Returns:
            Structured diff report matching ``geolibre diff --json``.
        """
        if (
            isinstance(tolerance, bool)
            or not isinstance(tolerance, (int, float))
            or not math.isfinite(tolerance)
            or not (0.0 <= float(tolerance) <= 1.0)
        ):
            raise ValueError("tolerance must be a finite number between 0 and 1.")
        before_file = workspace.resolve(before_path, must_exist=True)
        after_file = workspace.resolve(after_path, must_exist=True)
        _require_project(before_file, authoring.load_project(before_file))
        _require_project(after_file, authoring.load_project(after_file))

        img_before = (
            workspace.resolve(image_before, must_exist=True) if image_before is not None else None
        )
        img_after = (
            workspace.resolve(image_after, must_exist=True) if image_after is not None else None
        )
        report = _cli_diff.diff_projects(
            before_file,
            after_file,
            image_before=img_before,
            image_after=img_after,
            tolerance=float(tolerance),
        )
        return report.to_dict()

    # overwrite=True replaces an existing output dataset.
    @tool(kind="destructive")
    def convert_dataset(
        input_path: str,
        output_path: str,
        lon_field: str | None = None,
        lat_field: str | None = None,
        layer_name: str | None = None,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Convert a local vector dataset between supported geospatial formats.

        Supports GeoJSON, NDJSON, CSV/TSV, GeoParquet, FlatGeobuf, GeoPackage,
        and Shapefile. Both ``input_path`` and ``output_path`` are confined to
        the server's configured workspace roots.

        Args:
            input_path: Source vector dataset path inside the workspace.
            output_path: Destination path inside the workspace with a supported
                dataset extension.
            lon_field: Optional longitude column name for CSV/TSV inputs.
            lat_field: Optional latitude column name for CSV/TSV inputs.
            layer_name: Optional layer name for GeoPackage inputs or outputs.
            overwrite: Replace ``output_path`` if it already exists.

        Returns:
            Conversion summary with input/output formats and ``feature_count``.
        """
        src = workspace.resolve(input_path, must_exist=True)
        _reject_vrt_file(src)
        if src.stat().st_size > authoring.MAX_PROJECT_BYTES:
            raise ValueError(f"Input dataset exceeds the 256 MB read limit: {src.name}")
        dst = workspace.resolve_output(output_path, suffixes=DATASET_SUFFIXES, overwrite=overwrite)
        if dst.suffix.lower() == ".shp":
            # Ensure Shapefile sidecar companion files cannot escape via symlinks.
            for sidecar_ext in (".shx", ".dbf", ".prj", ".cpg"):
                workspace.resolve(dst.with_suffix(sidecar_ext))
        try:
            report = _cli_convert.convert_dataset(
                src,
                dst,
                lon_field=lon_field,
                lat_field=lat_field,
                layer_name=layer_name,
            )
        except (ImportError, RuntimeError) as exc:
            raise ValueError(str(exc)) from exc
        return report.to_dict()

    @tool(kind="read")
    def inspect_dataset(
        path: str,
        layer_name: str | None = None,
        lon_field: str | None = None,
        lat_field: str | None = None,
        sample_rows: int = 5,
    ) -> dict[str, Any]:
        """Inspect a local vector or raster geospatial file and return bounded metadata.

        Reports schema, geometry types, feature counts, CRS, bounds, and a small
        sample of properties for vector datasets, or dimensions, bands, dtypes,
        CRS, bounds, nodata, and COG/overview status for rasters.

        Args:
            path: Path to the local vector or raster file inside the workspace.
            layer_name: Optional layer name for multi-layer containers such as
                GeoPackage.
            lon_field: Optional longitude column name for CSV/TSV inputs.
            lat_field: Optional latitude column name for CSV/TSV inputs.
            sample_rows: Number of sample feature property records to include
                for vector datasets (0 to 20, default 5).

        Returns:
            Bounded metadata dictionary describing the dataset.
        """
        if isinstance(sample_rows, bool) or not isinstance(sample_rows, int):
            raise ValueError("sample_rows must be an integer between 0 and 20.")
        sample_limit = max(0, min(sample_rows, 20))
        file = workspace.resolve(path, must_exist=True)
        _reject_vrt_file(file)
        size_bytes = file.stat().st_size
        suffix = file.suffix.lower()

        raster_suffixes = {".tif", ".tiff", ".cog", ".img", ".jp2", ".nc"}
        if suffix in raster_suffixes:
            try:
                import rasterio
                from rasterio.warp import transform_bounds
            except ImportError as exc:
                raise ValueError(
                    "Inspecting raster files requires rasterio: pip install 'geolibre[raster]'"
                ) from exc
            try:
                with rasterio.Env(
                    GDAL_SKIP="VRT",
                    GDAL_VRT_ENABLE_PYTHON="NO",
                    GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
                    GDAL_HTTP_MAX_RETRY="0",
                    CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".none",
                ):
                    with rasterio.open(file) as ds:
                        if str(ds.driver).upper() == "VRT":
                            raise ValueError("Inspecting VRT datasets is not allowed.")
                        bounds = [float(v) for v in ds.bounds]
                        bounds_wgs84 = None
                        if ds.crs is not None:
                            try:
                                bounds_wgs84 = [
                                    float(v)
                                    for v in transform_bounds(ds.crs, "EPSG:4326", *ds.bounds)
                                ]
                            except Exception:
                                bounds_wgs84 = None
                        nodata = ds.nodata
                        if isinstance(nodata, float) and not math.isfinite(nodata):
                            nodata = None
                        overviews = [list(ds.overviews(i)) for i in ds.indexes]
                        img_tags = ds.tags(ns="IMAGE_STRUCTURE")
                        is_tiled = bool(ds.profile.get("tiled", False))
                        is_cog = bool(
                            str(img_tags.get("LAYOUT", "")).upper() == "COG"
                            or (is_tiled and any(overviews))
                        )
                        safe_tags = {
                            k: img_tags[k]
                            for k in ("COMPRESSION", "INTERLEAVE", "LAYOUT", "PREDICTOR")
                            if k in img_tags
                        }
                        return {
                            "path": str(file),
                            "kind": "raster",
                            "format": ds.driver,
                            "sizeBytes": size_bytes,
                            "width": ds.width,
                            "height": ds.height,
                            "bandCount": ds.count,
                            "dtypes": list(ds.dtypes),
                            "crs": str(ds.crs) if ds.crs is not None else None,
                            "bounds": bounds,
                            "boundsWgs84": bounds_wgs84,
                            "nodata": nodata,
                            "isTiled": is_tiled,
                            "overviews": overviews,
                            "isCog": is_cog,
                            "imageStructure": safe_tags,
                        }
            except Exception as exc:
                raise ValueError(f"Could not inspect raster file {file.name}: {exc}") from exc

        if size_bytes > authoring.MAX_PROJECT_BYTES:
            raise ValueError(f"Dataset exceeds the 256 MB inspection limit: {file.name}")

        truncated_field_names = False

        def _truncate_sample(props: Any) -> dict[str, Any]:
            nonlocal truncated_field_names
            if not isinstance(props, dict):
                return {}
            out: dict[str, Any] = {}
            for idx_k, (k, v) in enumerate(props.items()):
                if idx_k >= 50:
                    break
                key, was_trunc = _bound_field_name(k)
                if was_trunc:
                    truncated_field_names = True
                if isinstance(v, str) and len(v) > 200:
                    out[key] = v[:200] + "..."
                elif isinstance(v, (dict, list)):
                    out[key] = f"<{type(v).__name__} len={len(v)}>"
                else:
                    out[key] = v
            return out

        def _infer_field_types(features: list[dict[str, Any]]) -> list[dict[str, str]]:
            nonlocal truncated_field_names
            types: dict[str, str] = {}
            for feat in features[:500]:
                props = feat.get("properties")
                if not isinstance(props, dict):
                    continue
                for k, v in props.items():
                    key, was_trunc = _bound_field_name(k)
                    if was_trunc:
                        truncated_field_names = True
                    if len(types) >= 200 and key not in types:
                        continue
                    if v is None:
                        types.setdefault(key, "null")
                    elif isinstance(v, bool):
                        types[key] = "boolean"
                    elif isinstance(v, int):
                        if types.get(key) != "number":
                            types[key] = "integer"
                    elif isinstance(v, float):
                        types[key] = "number"
                    elif isinstance(v, str):
                        types[key] = "string"
                    else:
                        types[key] = type(v).__name__
            return [{"name": k, "type": t} for k, t in types.items()]

        def _features_bounds(features: list[dict[str, Any]]) -> list[float] | None:
            minx = miny = float("inf")
            maxx = maxy = float("-inf")
            found = False
            for feat in features:
                b = authoring.feature_bbox(feat)
                if b is None:
                    continue
                found = True
                minx = min(minx, b[0])
                miny = min(miny, b[1])
                maxx = max(maxx, b[2])
                maxy = max(maxy, b[3])
            return [minx, miny, maxx, maxy] if found else None

        if suffix in (".geojson", ".json", ".ndjson", ".geojsonl", ".csv", ".tsv"):
            fmt = _cli_convert._detect_format(file)
            fc = _cli_convert._read_feature_collection(
                file, fmt, lon_field=lon_field, lat_field=lat_field, layer_name=layer_name
            )
            features = fc.get("features") or []
            declared_crs = _geojson_declared_crs(fc) if fmt == "geojson" else None
            crs_label = (
                "EPSG:4326" if declared_crs is None or _is_wgs84_crs(declared_crs) else declared_crs
            )
            geom_types = sorted(
                {
                    str(f["geometry"]["type"])
                    for f in features
                    if isinstance(f.get("geometry"), dict) and f["geometry"].get("type")
                }
            )
            fields_list = _infer_field_types(features)
            samples = [_truncate_sample(f.get("properties")) for f in features[:sample_limit]]
            payload: dict[str, Any] = {
                "path": str(file),
                "kind": "vector",
                "format": fmt,
                "sizeBytes": size_bytes,
                "featureCount": len(features),
                "crs": crs_label,
                "bounds": _features_bounds(features),
                "geometryTypes": geom_types,
                "fields": fields_list,
                "sampleProperties": samples,
            }
            if truncated_field_names:
                payload["truncatedFieldNames"] = True
            return payload

        # GeoPandas-backed vector formats (Shapefile, GeoPackage, GeoParquet, FlatGeobuf, KML)
        vector_suffix_map = {
            ".parquet": "geoparquet",
            ".geoparquet": "geoparquet",
            ".pq": "geoparquet",
            ".fgb": "flatgeobuf",
            ".gpkg": "gpkg",
            ".shp": "shapefile",
            ".kml": "kml",
        }
        if suffix not in vector_suffix_map:
            raise ValueError(f"Unsupported dataset file extension: '{suffix}'")
        fmt = vector_suffix_map[suffix]
        try:
            import geopandas as gpd
        except ImportError as exc:
            raise ValueError(
                f"Inspecting {fmt} files requires GeoPandas: pip install 'geolibre[vector]'"
            ) from exc

        layers_list: list[str] | None = None
        if fmt in ("gpkg", "kml"):
            try:
                import pyogrio

                layers_list = [str(row[0]) for row in pyogrio.list_layers(file)]
            except Exception:
                layers_list = None

        try:
            if fmt == "geoparquet":
                gdf = gpd.read_parquet(file)
            elif layer_name:
                gdf = gpd.read_file(file, layer=layer_name)
            else:
                gdf = gpd.read_file(file)
        except Exception as exc:
            raise ValueError(f"Could not inspect vector file {file.name}: {exc}") from exc

        geom_series = None
        geom_col: str | None = None
        try:
            candidate_geom = gdf.geometry
            if hasattr(candidate_geom, "geom_type"):
                geom_series = candidate_geom
                geom_col = getattr(candidate_geom, "name", "geometry")
        except AttributeError:
            geom_series = None
            geom_col = None

        raw_crs = getattr(gdf, "crs", None)
        crs_str = str(raw_crs) if raw_crs is not None else None
        geom_types = (
            sorted({str(gt) for gt in geom_series.geom_type.dropna().unique().tolist()})
            if geom_series is not None and len(gdf) > 0
            else []
        )
        raw_bounds = (
            gdf.total_bounds.tolist()
            if geom_series is not None and len(gdf) > 0 and hasattr(gdf, "total_bounds")
            else None
        )
        bounds = (
            [float(v) for v in raw_bounds]
            if raw_bounds is not None and all(math.isfinite(float(v)) for v in raw_bounds)
            else None
        )
        fields = []
        for col, dtype in list(gdf.dtypes.items())[:200]:
            if col == geom_col:
                continue
            bounded_col, was_trunc = _bound_field_name(col)
            if was_trunc:
                truncated_field_names = True
            fields.append({"name": bounded_col, "type": str(dtype)})
        sample_props: list[dict[str, Any]] = []
        if sample_limit > 0 and len(gdf) > 0:
            sample_df = (
                gdf.drop(columns=[geom_col], errors="ignore").head(sample_limit)
                if geom_col is not None
                else gdf.head(sample_limit)
            )
            records = json.loads(sample_df.to_json(orient="records", date_format="iso"))
            sample_props = [_truncate_sample(rec) for rec in records]

        result: dict[str, Any] = {
            "path": str(file),
            "kind": "vector",
            "format": fmt,
            "sizeBytes": size_bytes,
            "featureCount": int(len(gdf)),
            "crs": crs_str,
            "bounds": bounds,
            "geometryTypes": geom_types,
            "fields": fields,
            "sampleProperties": sample_props,
        }
        if truncated_field_names:
            result["truncatedFieldNames"] = True
        if layers_list is not None:
            result["layers"] = layers_list
        return result

    # overwrite=True replaces an existing out_path.
    @tool(kind="destructive")
    def render_project_image(
        path: str,
        out_path: str | None = None,
        width: int = 800,
        height: int = 600,
        bbox: list[float] | None = None,
        fmt: str | None = None,
        overwrite: bool = False,
    ) -> CallToolResult:
        """Render a project headlessly to PNG, SVG, or GeoPDF for visual inspection.

        Delegates to the headless pure-Python renderer in ``geolibre.cli.render``.
        When rendering PNG, the response includes an inline MCP image block for
        visual inspection alongside structured metadata. When ``out_path`` is
        omitted, writes the PNG to a temporary file outside the workspace, reads
        it back, and deletes the temporary directory (nothing is written into
        the workspace, though a temporary file is written on disk).

        Args:
            path: Path to the ``.geolibre.json`` file inside the workspace.
            out_path: Optional workspace output path ending in ``.png``,
                ``.svg``, or ``.pdf``. Required for non-PNG formats.
            width: Output width in pixels (32 to 4096).
            height: Output height in pixels (32 to 4096).
            bbox: Optional ``[west, south, east, north]`` WGS84 bounding box.
            fmt: Optional explicit format: ``"png"``, ``"svg"``, or ``"geopdf"``.
                Inferred from ``out_path`` (or defaults to ``"png"``) when omitted.
            overwrite: Replace ``out_path`` if it already exists.

        Returns:
            Structured render metadata plus an inline PNG image block when the
            rendered format is PNG.
        """
        file = workspace.resolve(path, must_exist=True)
        if (
            isinstance(width, bool)
            or isinstance(height, bool)
            or not isinstance(width, int)
            or not isinstance(height, int)
        ):
            raise ValueError("width and height must be integers between 32 and 4096.")
        if not (32 <= width <= 4096 and 32 <= height <= 4096):
            raise ValueError("width and height must be between 32 and 4096 pixels.")

        bbox_tuple: tuple[float, float, float, float] | None = None
        if bbox is not None:
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                raise ValueError("bbox must be a 4-element [west, south, east, north] list.")
            parsed_bbox: list[float] = []
            for item in bbox:
                if isinstance(item, bool) or not isinstance(item, (int, float)):
                    raise ValueError("bbox values must be finite numbers.")
                val = float(item)
                if not math.isfinite(val):
                    raise ValueError("bbox values must be finite numbers.")
                parsed_bbox.append(val)
            bbox_tuple = (parsed_bbox[0], parsed_bbox[1], parsed_bbox[2], parsed_bbox[3])

        normalized_fmt: str | None = None
        if fmt is not None:
            if not isinstance(fmt, str) or not fmt.strip():
                raise ValueError("fmt must be one of 'png', 'svg', or 'geopdf'.")
            normalized_fmt = fmt.strip().lower()
            if normalized_fmt == "pdf":
                normalized_fmt = "geopdf"
            if normalized_fmt not in {"png", "svg", "geopdf"}:
                raise ValueError(
                    f"Unsupported render format {fmt!r}; expected 'png', 'svg', or 'geopdf'."
                )

        # Validate project readability and size cap before invoking the renderer.
        authoring.load_project(file)

        suffix_to_fmt = {".png": "png", ".svg": "svg", ".pdf": "geopdf"}
        if out_path is not None:
            destination = workspace.resolve_output(
                out_path, suffixes=RENDER_SUFFIXES, overwrite=overwrite
            )
            inferred_fmt = suffix_to_fmt[destination.suffix.lower()]
            if normalized_fmt is not None and normalized_fmt != inferred_fmt:
                raise ValueError(
                    f"fmt={fmt!r} does not match output extension {destination.suffix!r}."
                )
            target_fmt = normalized_fmt or inferred_fmt
            try:
                report = _cli_render.render_project(
                    file,
                    destination,
                    fmt=target_fmt,
                    width=width,
                    height=height,
                    bbox=bbox_tuple,
                )
            except (ImportError, RuntimeError) as exc:
                raise ValueError(
                    f"Headless image rendering failed: {exc}. "
                    "Verify the renderer dependencies are available."
                ) from exc
            rendered_bytes = destination.read_bytes()
            payload: dict[str, Any] = {
                "path": str(destination),
                "sourceProject": str(file),
                "format": report.format,
                "width": report.width,
                "height": report.height,
                "bbox": report.bbox,
                "featureCount": report.feature_count,
                "bytes": len(rendered_bytes),
            }
            content: list[Any] = (
                [
                    ImageContent(
                        type="image",
                        data=base64.b64encode(rendered_bytes).decode("ascii"),
                        mimeType="image/png",
                    )
                ]
                if report.format == "png"
                else []
            )
            return CallToolResult(content=content, structured_content=payload)

        if normalized_fmt is not None and normalized_fmt != "png":
            raise ValueError("out_path is required when rendering non-PNG formats.")

        with tempfile.TemporaryDirectory(prefix="geolibre-render-") as tmp_dir:
            tmp_png = Path(tmp_dir) / "preview.png"
            try:
                report = _cli_render.render_project(
                    file,
                    tmp_png,
                    fmt="png",
                    width=width,
                    height=height,
                    bbox=bbox_tuple,
                )
            except (ImportError, RuntimeError) as exc:
                raise ValueError(
                    f"Headless image rendering failed: {exc}. "
                    "Verify the renderer dependencies are available."
                ) from exc
            rendered_bytes = tmp_png.read_bytes()

        payload = {
            "sourceProject": str(file),
            "format": report.format,
            "width": report.width,
            "height": report.height,
            "bbox": report.bbox,
            "featureCount": report.feature_count,
            "bytes": len(rendered_bytes),
        }
        return CallToolResult(
            content=[
                ImageContent(
                    type="image",
                    data=base64.b64encode(rendered_bytes).decode("ascii"),
                    mimeType="image/png",
                )
            ],
            structured_content=payload,
        )

    # -- streaming layers, Model Builder, and appParameters -------------------

    @tool(kind="add")
    def add_streaming_layer(
        path: str,
        name: str,
        protocol: str,
        url: str,
        topic: str | None = None,
        entity_id_field: str | None = None,
        timestamp_field: str | None = None,
        trail_max_points: int | None = None,
        max_entities: int | None = None,
        temporal_window_ms: float | None = None,
        poll_interval_ms: float | None = None,
        geofences: list[dict[str, Any]] | None = None,
        style: dict[str, Any] | None = None,
        index: int | None = None,
    ) -> dict[str, Any]:
        """Add a streaming layer record (WebSocket, SSE, MQTT, or OGC SensorThings).

        Persists the layer's ``streaming`` subscription configuration and an
        initial GeoJSON snapshot in the project file. When loaded in the app,
        the layer currently renders its stored GeoJSON snapshot as a static
        layer until automatic live subscription startup is wired on project open.

        Args:
            path: Path to the ``.geolibre.json`` file.
            name: Layer display name.
            protocol: One of ``"websocket"``, ``"sse"``, ``"mqtt"``,
                ``"sensorthings"``.
            url: Endpoint URL matching ``protocol`` (no embedded credentials).
            topic: Optional MQTT topic or SensorThings relative path/query.
            entity_id_field: Optional property name identifying each entity.
            timestamp_field: Optional property name containing timestamps.
            trail_max_points: Optional max trail positions per entity (>= 1).
            max_entities: Optional max distinct entities tracked (>= 1).
            temporal_window_ms: Optional sliding temporal window in ms (> 0).
            poll_interval_ms: Optional SensorThings HTTP poll interval in ms (> 0).
            geofences: Optional list of polygon/circle geofence objects.
            style: Optional style overrides merged into the default layer style.
            index: Optional draw-order position.

        Returns:
            Project summary including ``addedLayerId`` and ``protocol``.
        """
        layer = _build_layer(
            _project.streaming_layer,
            name,
            protocol,
            url,
            topic=topic,
            entity_id_field=entity_id_field,
            timestamp_field=timestamp_field,
            trail_max_points=trail_max_points,
            max_entities=max_entities,
            temporal_window_ms=temporal_window_ms,
            poll_interval_ms=poll_interval_ms,
            geofences=geofences,
            style=style,
        )
        with edit(path) as (file, project):
            layer_id = authoring.add_layer(project, layer, index=index)
        return _summarize(
            file,
            project,
            addedLayerId=layer_id,
            layerName=layer["name"],
            protocol=protocol,
        )

    @tool(kind="read")
    def list_models(path: str) -> dict[str, Any]:
        """List all saved Model Builder processing pipelines in a project.

        Args:
            path: Path to the ``.geolibre.json`` file.

        Returns:
            Project summary including ``models``.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        _require_project(file, project)
        return _summarize(file, project, models=authoring.model_summary(project))

    # overwrite=True replaces a saved model.
    @tool(kind="destructive")
    def add_model(
        path: str,
        name: str,
        steps: list[dict[str, Any]] | None = None,
        graph: dict[str, Any] | None = None,
        model_id: str | None = None,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Save a reusable Model Builder processing pipeline to the project.

        Provide either a linear ``steps`` chain, a directed ``graph`` (``nodes``
        and ``edges``), or both. For graph input node ``layerId`` values, an
        exact layer ID takes precedence over a matching layer name; otherwise a
        value that uniquely matches a layer name in the project is resolved to
        that layer's id.

        Args:
            path: Path to the ``.geolibre.json`` file.
            name: Human-readable model name.
            steps: Optional list of linear step dicts (``toolId``,
                ``parameters``, optional ``id`` / ``inputParam``).
            graph: Optional Model Builder DAG dict with ``nodes`` and ``edges``.
            model_id: Optional explicit model id; generated when omitted.
            overwrite: Replace an existing model with the same id.

        Returns:
            Project summary including the saved ``model``.
        """
        with edit(path) as (file, project):
            model = authoring.add_model(
                project,
                name,
                steps=steps,
                graph=graph,
                model_id=model_id,
                overwrite=overwrite,
            )
        return _summarize(file, project, model=_project.redact_model(model))

    @tool(kind="destructive")
    def remove_model(path: str, model: str | int) -> dict[str, Any]:
        """Remove a saved Model Builder pipeline by id, name, or 0-based index.

        Args:
            path: Path to the ``.geolibre.json`` file.
            model: Model id, name, or 0-based index.

        Returns:
            Project summary including the remaining ``models``.
        """
        with edit(path) as (file, project):
            remaining = authoring.remove_model(project, model)
        return _summarize(file, project, models=remaining)

    @tool(kind="read")
    def list_app_parameters(path: str) -> dict[str, Any]:
        """List all project-level reactive ``appParameters`` controls.

        Args:
            path: Path to the ``.geolibre.json`` file.

        Returns:
            Project summary including ``appParameters``.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        _require_project(file, project)
        return _summarize(file, project, appParameters=authoring.app_parameter_summary(project))

    # overwrite=True replaces a parameter.
    @tool(kind="destructive")
    def add_app_parameter(
        path: str,
        param_id: str,
        param_type: str,
        label: str | None = None,
        description: str | None = None,
        value: Any = None,
        default_value: Any = None,
        min_value: float | None = None,
        max_value: float | None = None,
        step: float | None = None,
        unit: str | None = None,
        options: list[Any] | None = None,
        min_date: str | None = None,
        max_date: str | None = None,
        overwrite: bool = False,
    ) -> dict[str, Any]:
        """Add (or replace) a reactive ``appParameters`` control in the project.

        Args:
            path: Path to the ``.geolibre.json`` file.
            param_id: Stable identifier matching ``^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$``.
            param_type: ``"number"``, ``"select"``, ``"boolean"``,
                ``"date-range"``, or ``"aoi"``.
            label: Optional control label (defaults to ``param_id``).
            description: Optional helper caption.
            value: Optional active parameter value.
            default_value: Optional default/reset value.
            min_value: Minimum bound for ``"number"`` parameters.
            max_value: Maximum bound for ``"number"`` parameters.
            step: Positive step increment for ``"number"`` parameters.
            unit: Optional unit suffix for ``"number"`` parameters.
            options: Non-empty option list for ``"select"`` parameters.
            min_date: Optional earliest ISO date for ``"date-range"`` parameters.
            max_date: Optional latest ISO date for ``"date-range"`` parameters.
            overwrite: Replace an existing parameter with the same id.

        Returns:
            Project summary including the stored ``appParameter``.
        """
        with edit(path) as (file, project):
            param = authoring.add_app_parameter(
                project,
                param_id,
                param_type,
                label=label,
                description=description,
                value=value,
                default_value=default_value,
                min_value=min_value,
                max_value=max_value,
                step=step,
                unit=unit,
                options=options,
                min_date=min_date,
                max_date=max_date,
                overwrite=overwrite,
            )
        return _summarize(file, project, appParameter=_project.redact_app_parameter(param))

    # Replaces every parameter; an empty list clears them.
    @tool(kind="destructive")
    def set_app_parameters(
        path: str,
        parameters: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Replace all project-level reactive ``appParameters`` controls.

        Pass an empty list to clear all ``appParameters`` from the project.

        Args:
            path: Path to the ``.geolibre.json`` file.
            parameters: List of parameter specification objects (camelCase or
                snake_case keys).

        Returns:
            Project summary including the updated ``appParameters``.
        """
        with edit(path) as (file, project):
            updated = authoring.set_app_parameters(project, parameters)
        return _summarize(file, project, appParameters=updated)

    @tool(kind="destructive")
    def remove_app_parameter(path: str, param_id: str) -> dict[str, Any]:
        """Remove a reactive ``appParameters`` control by id.

        Args:
            path: Path to the ``.geolibre.json`` file.
            param_id: Parameter id to remove.

        Returns:
            Project summary including the remaining ``appParameters``.
        """
        with edit(path) as (file, project):
            remaining = authoring.remove_app_parameter(project, param_id)
        return _summarize(file, project, appParameters=remaining)

    register_preview_tools(
        server.resource,
        tool,
        workspace,
        preview_sessions,
        show_map_html=lambda: SHOW_MAP_HTML,
        missing_resource_error=ResourceError,
        structured_tool_result=lambda payload: CallToolResult(
            content=[], structured_content=payload
        ),
    )
    register_live_tools(tool, workspace, load_geojson)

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
