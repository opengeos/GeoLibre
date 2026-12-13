"""Live GeoLibre Desktop relay MCP tools."""

from __future__ import annotations

import base64
import contextlib
import functools
import secrets
from typing import Any, Callable

import anyio

from .. import authoring
from .. import project as _project
from .._map_view import validate_bounds
from . import live
from .workspace import IMAGE_SUFFIXES, Workspace

#: How long ``live_set_plugin_active`` waits for a plugin to turn on and
#: register its tools.
PLUGIN_ACTIVATION_TIMEOUT_SECONDS = 30.0

#: How long ``live_call_plugin_tool`` waits for a plugin tool's result.
PLUGIN_TOOL_TIMEOUT_SECONDS = 120.0


def register_live_tools(
    tool: Callable[..., Callable[[Callable[..., Any]], Any]],
    workspace: Workspace,
    load_geojson: Callable[[Any], tuple[dict[str, Any], str | None]],
) -> None:
    """Register all ``live_*`` desktop-relay MCP tools."""
    # -- live desktop session -------------------------------------------------
    # These talk to a loopback relay GeoLibre Desktop runs (the desktop
    # shell's own, or the Jupyter relay; see live.py). They do not write the project file;
    # the user saves in the app when the session should persist.
    #
    # Their kinds describe what a call does to the map on screen, the same way
    # the file tools' kinds describe the project: a live_set_* changes a
    # setting in place (update), except live_set_plugin_active which runs
    # plugin code (destructive); a live_add_* or live_run_* adds layers; and
    # live_remove_layer is destructive. The app's undo history can usually
    # bring a removed layer back, but an MCP client has no undo, and a layer
    # that was never saved has nowhere else to come back from.

    @tool(kind="read")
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

    @tool(kind="read")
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

    @tool(kind="read")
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

    @tool(kind="read")
    def live_list_plugins() -> list[dict[str, Any]]:
        """List the plugins installed in GeoLibre Desktop.

        Returns:
            One dict per plugin with ``id``, ``name``, ``active``, and ``tools``:
            the assistant tools of an active plugin (``name``, ``description``,
            ``inputSchema``), empty for an inactive one.
        """
        return live.require().call("listPlugins")

    # Turning a plugin on runs its activate code with a scoped app that can
    # remove user layers or reach the network.
    @tool(kind="destructive", open_world=True)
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
        return live.require().call(
            "setPluginActive",
            {"pluginId": plugin_id, "active": active},
            timeout=PLUGIN_ACTIVATION_TIMEOUT_SECONDS,
        )

    # A plugin's tool can do anything, so it gets the protocol's cautious defaults.
    @tool(kind="destructive", open_world=True)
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

    @tool(kind="read")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
    def live_fit_bounds(bounds: list[float]) -> dict[str, Any]:
        """Fit the open map to valid ``[west, south, east, north]`` bounds.

        Non-finite values, ``south > north``, and invalid ``west > east``
        boxes raise an error.

        Args:
            bounds: West, south, east, north.

        Returns:
            The bounds that were sent. A box with ``west > east`` is unwrapped,
            so the returned ``east`` may exceed 180.
        """
        sent = validate_bounds(bounds)
        live.require().call("fitBounds", {"bounds": sent})
        return {"bounds": sent}

    @tool(kind="update")
    def live_zoom_to_layer(layer_id: str) -> dict[str, Any]:
        """Fit the open map to one layer already on it.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            The layer id that was framed.
        """
        live.require().call("zoomToLayer", {"layerId": layer_id})
        return {"layerId": layer_id}

    # The app fetches the style, a catalog name's included.
    @tool(kind="update", open_world=True)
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

    # Fetches `data` when it is a URL.
    @tool(kind="add", open_world=True)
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

    # The app loads the tiles from the URL.
    @tool(kind="add", open_world=True)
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

    # The app reads the COG from the URL.
    @tool(kind="add", open_world=True)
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

    # An http(s) source goes to live_add_cog, and the app reads the URL.
    @tool(kind="add", open_world=True)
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

    @tool(kind="add")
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

    @tool(kind="add")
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

    @tool(kind="read")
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

    @tool(kind="read")
    def live_get_selected_features() -> list[dict[str, Any]]:
        """Return the GeoJSON features currently selected in GeoLibre Desktop.

        Returns:
            A list of zero or more selected GeoJSON Feature dicts.
        """
        value = live.require().call("getSelectedFeatures")
        if not isinstance(value, list):
            raise ValueError(f"GeoLibre returned an unexpected feature list: {value!r}")
        return value

    @tool(kind="read")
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

    @tool(kind="read")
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

    @tool(kind="update")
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

    @tool(kind="read")
    def live_get_identify() -> dict[str, Any]:
        """Return the active click-to-identify target on the open map.

        Returns:
            A dict with ``layerId`` (a layer id, a list of layer ids,
            ``"all"``, or ``None``).
        """
        value = live.require().call("getIdentify")
        return {"layerId": value}

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="update")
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

    @tool(kind="destructive")
    def live_remove_layer(layer_id: str) -> dict[str, Any]:
        """Remove a layer from the open map.

        Args:
            layer_id: The layer id from ``live_list_layers``.

        Returns:
            The layer id that was removed.
        """
        live.require().call("removeLayer", {"layerId": layer_id})
        return {"layerId": layer_id}

    @tool(kind="read")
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

    # Algorithms only add result layers; none edits or removes one. DuckDB-backed
    # algorithms can download spatial or community extensions on first use.
    @tool(kind="add", open_world=True)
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

    # Cold-cache catalog loading falls back to fetching the upstream snapshot URL.
    @tool(kind="read", open_world=True)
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

    # Outputs are added as new layers; catalog fallback and remote raster/LiDAR
    # inputs can reach the network.
    @tool(kind="add", open_world=True)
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

    # Outputs are added as new layers; catalog fallback and Whitebox nodes with
    # remote raster/LiDAR inputs can reach the network.
    @tool(kind="add", open_world=True)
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

    # overwrite=True replaces an existing out_path.
    @tool(kind="destructive")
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
            authoring.write_bytes_atomic(destination, png)
            return {"path": str(destination), "bytes": len(png)}
        return {"dataUrl": str(data_url), "bytes": len(png)}
