"""Widget-free operations on whole GeoLibre project dicts.

The ``project`` package *builds* pieces (a layer, a plugin-state blob). This module
*applies* them to a project: adding and restyling layers, moving the camera,
composing the map controls, and reading a project back as a summary.

Everything here is pure Python on plain dicts, with no widget, no browser, and
no network. :class:`geolibre.Map` delegates to these functions so the Jupyter
widget and the MCP server (:mod:`geolibre.mcp`) share one implementation rather
than growing two copies of the same composition rules.
"""

from __future__ import annotations

import copy
import json
import math
import os
import secrets
import stat
import uuid
import warnings
from pathlib import Path
from typing import Any, Callable, Iterable

from . import project as _project
from .basemaps import BASEMAPS, resolve_basemap
from .color_ramp import VECTOR_COLOR_RAMPS, graduated_stops
from .legends import get_builtin_legend

# Control placement/orientation vocabularies, shared with Map so the widget and
# the MCP server reject the same values.
CONTROL_POSITIONS = _project.CONTROL_POSITIONS
ORIENTATIONS = frozenset({"vertical", "horizontal"})
LEGEND_SHAPES = frozenset({"square", "circle", "line"})

# The pseudo-id the swipe control uses for the basemap (maplibre-swipe.ts).
BASEMAP_LAYER_ID = "__basemap__"

# Layer types the app always draws through a single MapLibre raster style layer
# named `layer-<id>-raster` (see the style layer id helpers in the core layer
# sync). `mbtiles` and `pmtiles` reach the same shape only when they carry
# raster tiles, and `video` uses its own suffix, so those are resolved per
# layer in `_style_layer_ids` rather than listed here.
RASTER_STYLE_LAYER_TYPES = frozenset({"raster", "wms", "wmts", "xyz"})

# Cap a project file read from disk. A project inlines its GeoJSON, so the
# ceiling has to clear _MAX_GEOJSON_BYTES for a single layer with room for a few
# more; past that the caller is better served by a tiled source than by loading
# the whole thing into memory.
MAX_PROJECT_BYTES = 256 * 1024 * 1024


# -- file I/O -----------------------------------------------------------------


def _finite(value: Any, field: str) -> float:
    """Coerce to float, rejecting the values JSON cannot represent.

    ``json.loads`` turns an out-of-range literal like ``1e400`` into ``inf``
    without raising, and ``json.dumps`` writes it back as a bare ``Infinity``
    token, which is not valid JSON per RFC 8259 and fails the app's
    ``JSON.parse``. Every camera field a client can set goes through here so
    that never reaches the file.

    Args:
        value: The client-supplied number.
        field: The field name, for the error message.

    Returns:
        The value as a float.

    Raises:
        ValueError: If the value is not finite.
    """
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{field} must be a finite number, got {number}")
    return number


def parse_project_bytes(raw: bytes, source: str | Path = "<memory>") -> dict[str, Any]:
    """Parse raw UTF-8 JSON bytes into a normalized GeoLibre project dict.

    Args:
        raw: Raw UTF-8 project file bytes.
        source: Display label for error messages.

    Returns:
        The parsed project dict with ``layers`` guaranteed to be a list.

    Raises:
        ValueError: If ``raw`` exceeds ``MAX_PROJECT_BYTES``, is not valid UTF-8
            JSON, or does not decode to a JSON object.
    """
    if len(raw) > MAX_PROJECT_BYTES:
        raise ValueError(f"Project file exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB limit")
    try:
        data = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Project file is not valid JSON: {source} ({exc})") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Project file must contain a JSON object: {source}")
    # `layers` is the one field every operation here indexes into. Seeding it
    # keeps a hand-written or truncated project usable instead of raising a
    # KeyError from deep inside an unrelated call.
    if not isinstance(data.get("layers"), list):
        data["layers"] = []
    return data


def load_project(path: str | Path) -> dict[str, Any]:
    """Read a ``.geolibre.json`` file into a project dict.

    Args:
        path: Path to the project file.

    Returns:
        The parsed project dict.

    Raises:
        ValueError: If the file is missing, oversized, not JSON, or not a
            project object.
    """
    file = Path(path).expanduser()
    if not file.is_file():
        raise ValueError(f"Project file not found: {file}")
    if file.stat().st_size > MAX_PROJECT_BYTES:
        raise ValueError(f"Project file exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB limit")
    return parse_project_bytes(file.read_bytes(), file)


_GEOJSON_TYPES = frozenset(
    {
        "FeatureCollection",
        "Feature",
        "GeometryCollection",
        "Point",
        "MultiPoint",
        "LineString",
        "MultiLineString",
        "Polygon",
        "MultiPolygon",
    }
)


def _serialize_json_key(key: Any) -> str:
    """Encode a dict key matching Python's standard ``json.dumps`` semantics."""
    if isinstance(key, str):
        return json.dumps(key, allow_nan=False)
    if isinstance(key, bool):
        return '"true"' if key else '"false"'
    if key is None:
        return '"null"'
    if isinstance(key, (int, float)):
        return json.dumps(json.dumps(key, allow_nan=False))
    raise TypeError(f"keys must be str, int, float, bool or None, not {type(key).__name__}")


def _serialize_project_value(value: Any, depth: int) -> str:
    """Serialize a project value with indented structure and compact GeoJSON."""
    if isinstance(value, dict):
        if isinstance(value.get("type"), str) and value["type"] in _GEOJSON_TYPES:
            return json.dumps(value, separators=(",", ":"), allow_nan=False)
        if not value:
            return "{}"
        pad = "  " * (depth + 1)
        close_pad = "  " * depth
        entries = [
            f"{_serialize_json_key(key)}: {_serialize_project_value(entry, depth + 1)}"
            for key, entry in value.items()
        ]
        return "{\n" + pad + (",\n" + pad).join(entries) + "\n" + close_pad + "}"
    if isinstance(value, (list, tuple)):
        if not value:
            return "[]"
        pad = "  " * (depth + 1)
        close_pad = "  " * depth
        entries = [_serialize_project_value(entry, depth + 1) for entry in value]
        return "[\n" + pad + (",\n" + pad).join(entries) + "\n" + close_pad + "]"
    return json.dumps(value, allow_nan=False)


def serialize_project_bytes(project: dict[str, Any], *, max_bytes: int | None = None) -> bytes:
    """Serialize a project dict to formatted UTF-8 bytes with an optional byte cap."""
    encoded = (_serialize_project_value(project, 0) + "\n").encode("utf-8")
    if max_bytes is not None and len(encoded) > max_bytes:
        raise ValueError(f"Project file exceeds the {max_bytes // (1024 * 1024)} MB limit")
    return encoded


def write_bytes_atomic(
    path: str | Path,
    payload: bytes,
    *,
    before_replace: Callable[[], None] | None = None,
    mode: int = 0o666,
) -> Path:
    """Atomically write raw bytes to ``path`` via a sibling temp file and ``os.replace``.

    Parent directories are created. Newly created files use ``mode`` masked by
    the process umask (default ``0o666``, matching ``Path.write_bytes``; pass
    ``0o600`` for owner-only files such as saved projects), while replacing an
    existing file preserves its mode. If an error occurs before replacement
    completes, the temporary file is unlinked and any existing destination file
    is left intact.
    """
    file = Path(path).expanduser()
    file.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd: int | None = None
    temporary: Path | None = None
    for _ in range(32):
        candidate = file.parent / f".{file.name}.{secrets.token_hex(8)}.tmp"
        try:
            fd = os.open(candidate, flags, mode)
            temporary = candidate
            break
        except FileExistsError:
            continue
    if fd is None or temporary is None:
        raise OSError(f"Could not allocate temporary file alongside {file}")
    try:
        with os.fdopen(fd, "wb") as handle:
            fd = None
            handle.write(payload)
        if file.exists():
            os.chmod(temporary, stat.S_IMODE(file.stat().st_mode))
        if before_replace is not None:
            before_replace()
        os.replace(temporary, file)
    except BaseException:
        if fd is not None:
            os.close(fd)
        temporary.unlink(missing_ok=True)
        raise
    return file


def save_project_bytes(
    path: str | Path,
    payload: bytes,
    *,
    before_replace: Callable[[], None] | None = None,
) -> Path:
    """Atomically write serialized UTF-8 LF-only project bytes to disk.

    Always writes LF line endings (binary mode) so project files produce
    identical SHA-256 ``projectVersion`` fingerprints across platforms. Newly
    created project files default to owner-only ``0o600`` permissions.

    Raises:
        ValueError: If ``payload`` exceeds :data:`MAX_PROJECT_BYTES`.
    """
    if len(payload) > MAX_PROJECT_BYTES:
        raise ValueError(f"Project exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB save limit")
    return write_bytes_atomic(path, payload, before_replace=before_replace, mode=0o600)


def save_project(path: str | Path, project: dict[str, Any]) -> Path:
    """Write a project dict to disk as formatted UTF-8 JSON with LF line endings.

    Parent directories are created. The file is written with a trailing LF
    newline and two-space indentation so it reads, diffs, and hashes
    identically across platforms.

    The write goes to a temporary file alongside the destination and is then
    moved into place, so an interrupted write cannot leave a half-written
    project where a complete one used to be. A project inlines its GeoJSON and
    can approach ``MAX_PROJECT_BYTES``, and the MCP server rewrites the whole
    file on every edit, so a truncating write is a real way to lose work.

    Note:
        This writes *verbatim*, credentials included. It is the lossless
        primitive the MCP server round-trips a user's own project file through,
        where stripping an API key on every small edit would quietly destroy the
        file's usefulness. :meth:`geolibre.Map.save_project` is the counterpart
        for producing a file to share: it redacts unless
        ``keep_credentials=True``. Run a project through
        :func:`geolibre.project.redact_credentials` before calling this if the
        result is going anywhere untrusted.

    Args:
        path: Destination path.
        project: The project dict to serialize, written as given.

    Returns:
        The resolved path written to.
    """
    return save_project_bytes(path, serialize_project_bytes(project))


# -- layer lookup -------------------------------------------------------------


def layers_of(project: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the project's layer list, creating it when absent."""
    layers = project.get("layers")
    if not isinstance(layers, list):
        layers = []
        project["layers"] = layers
    return layers


def find_layer(project: dict[str, Any], ref: str) -> dict[str, Any]:
    """Resolve a layer by id or by display name.

    An exact id match wins outright, so a layer whose *name* happens to equal
    another layer's *id* cannot shadow it. Name matching is tried next, exact
    first and then case-insensitively.

    Args:
        project: The project dict.
        ref: A layer id or display name.

    Returns:
        The matching layer dict (the live object, not a copy).

    Raises:
        ValueError: If nothing matches, or if a name matches several layers.
    """
    layers = [layer for layer in layers_of(project) if isinstance(layer, dict)]
    for layer in layers:
        if layer.get("id") == ref:
            return layer
    for match_name in (
        lambda layer: layer.get("name") == ref,
        lambda layer: str(layer.get("name", "")).casefold() == ref.casefold(),
    ):
        matches = [layer for layer in layers if match_name(layer)]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise ValueError(
                f"{len(matches)} layers are named {ref!r}; reference it by id instead "
                f"(ids: {', '.join(str(layer.get('id')) for layer in matches)})"
            )
    known = ", ".join(f"{layer.get('name')!r}" for layer in layers) or "none"
    raise ValueError(f"No layer matches {ref!r}. Layers in this project: {known}")


def resolve_layer_ids(project: dict[str, Any], refs: Iterable[str]) -> list[str]:
    """Resolve layer ids/names to ids, passing the basemap pseudo-id through.

    Args:
        project: The project dict.
        refs: Layer ids, layer names, or ``"__basemap__"``.

    Returns:
        The resolved layer ids, in input order.

    Raises:
        ValueError: If a reference matches no layer or several.
    """
    return [ref if ref == BASEMAP_LAYER_ID else str(find_layer(project, ref)["id"]) for ref in refs]


# -- reading ------------------------------------------------------------------


def layer_summary(layer: dict[str, Any]) -> dict[str, Any]:
    """Summarize one layer for display, omitting any inlined data.

    A GeoJSON layer's ``geojson`` blob can be tens of megabytes, so it is
    reported as a feature count rather than echoed back. The source URL is
    reported with its credentials stripped: a summary exists to be shown, and
    both callers show it somewhere untrusted (a notebook cell that gets
    committed, an MCP tool result that goes to a model client).

    Args:
        layer: A layer dict.

    Returns:
        A small dict of the layer's identity, visibility, and source.
    """
    summary: dict[str, Any] = {
        "id": layer.get("id"),
        "name": layer.get("name"),
        "type": layer.get("type"),
        "visible": bool(layer.get("visible", True)),
        "opacity": layer.get("opacity", 1),
    }
    source = layer.get("source")
    if isinstance(source, dict):
        url = source.get("url") or (source.get("tiles") or [None])[0]
        if url:
            summary["source"] = _project.redact_url(str(url))
    streaming = layer.get("streaming")
    if isinstance(streaming, dict):
        streaming_url = streaming.get("url")
        summary["streaming"] = {
            "protocol": streaming.get("protocol"),
            **(
                {"url": _project.redact_url(str(streaming_url))}
                if isinstance(streaming_url, str) and streaming_url
                else {}
            ),
        }
    geojson = layer.get("geojson")
    if isinstance(geojson, dict):
        features = geojson.get("features")
        summary["featureCount"] = len(features) if isinstance(features, list) else 0
    style = layer.get("style")
    if isinstance(style, dict) and style.get("vectorStyleMode") not in (None, "single"):
        summary["symbology"] = {
            "mode": style.get("vectorStyleMode"),
            "property": style.get("vectorStyleProperty"),
            "colorRamp": style.get("vectorStyleColorRamp"),
        }
    return summary


def describe_project(project: dict[str, Any]) -> dict[str, Any]:
    """Summarize a project: its camera, basemap, layers, and map controls.

    URLs come back with their credentials stripped, as in :func:`layer_summary`;
    several basemap providers put an API key in the style URL itself.

    Args:
        project: The project dict.

    Returns:
        A compact, JSON-serializable overview.
    """
    plugins = project.get("plugins")
    controls: list[str] = []
    if isinstance(plugins, dict):
        settings = plugins.get("settings")
        active = plugins.get("activePluginIds")
        active_ids = set(active) if isinstance(active, list) else set()
        if isinstance(settings, dict):
            # Swipe renders only while its plugin is active, so a settings blob
            # left behind by a deactivated control is not a live control. The
            # legend and colorbar are drawn by the components plugin from their
            # settings alone, so they are read from settings only.
            if _project.SWIPE_PLUGIN_ID in settings and _project.SWIPE_PLUGIN_ID in active_ids:
                controls.append("swipe")
            components = settings.get(_project.COMPONENTS_PLUGIN_ID)
            if isinstance(components, dict):
                controls.extend(key for key in ("legend", "colorbar") if key in components)
    map_legend = project.get("legend")
    if isinstance(map_legend, dict) and map_legend.get("panelVisible") is True:
        controls.append("map-legend")
    basemap_url = project.get("basemapStyleUrl")
    return {
        "name": project.get("name"),
        "version": project.get("version"),
        "mapView": project.get("mapView"),
        "basemapStyleUrl": (
            _project.redact_url(str(basemap_url)) if basemap_url is not None else basemap_url
        ),
        "layerCount": len(layers_of(project)),
        "layers": [layer_summary(layer) for layer in layers_of(project) if isinstance(layer, dict)],
        "mapControls": controls,
        **({"bookmarks": bookmark_summary(project)} if project.get("bookmarks") else {}),
        **({"models": model_summary(project)} if project.get("models") else {}),
        **(
            {"appParameters": app_parameter_summary(project)}
            if project.get("appParameters")
            else {}
        ),
    }


def layer_properties(layer: dict[str, Any]) -> dict[str, list[Any]]:
    """Collect the distinct property values of an inlined GeoJSON layer.

    Lets a caller discover what a layer can be styled or filtered by without
    reading the whole feature collection back.

    Args:
        layer: A layer dict carrying an inlined ``geojson`` FeatureCollection.

    Returns:
        A mapping of property name to up to 25 sample values (in first-seen
        order).

    Raises:
        ValueError: If the layer carries no inlined GeoJSON.
    """
    geojson = layer.get("geojson")
    if not isinstance(geojson, dict):
        raise ValueError(
            f"Layer {layer.get('name')!r} has no inlined GeoJSON, so its properties "
            "cannot be read without fetching the source."
        )
    samples: dict[str, list[Any]] = {}
    for feature in geojson.get("features", []):
        if not isinstance(feature, dict):
            continue
        properties = feature.get("properties")
        if not isinstance(properties, dict):
            continue
        for key, value in properties.items():
            seen = samples.setdefault(key, [])
            if len(seen) < 25 and value not in seen:
                seen.append(value)
    return samples


def column_values(layer: dict[str, Any], column: str) -> list[Any]:
    """Read one property's values across an inlined GeoJSON layer's features.

    Args:
        layer: A layer dict carrying an inlined ``geojson`` FeatureCollection.
        column: The feature property name.

    Returns:
        The raw values, one per feature (``None`` where the property is absent).

    Raises:
        ValueError: If the layer has no inlined GeoJSON, or the property is
            absent from every feature, or present but null in all of them.
    """
    geojson = layer.get("geojson")
    if not isinstance(geojson, dict):
        raise ValueError(
            f"Layer {layer.get('name')!r} has no inlined GeoJSON, so column "
            f"{column!r} cannot be read."
        )
    values = []
    present = False
    for feature in geojson.get("features", []):
        if not isinstance(feature, dict):
            continue
        # GeoJSON permits `"properties": null`, so this cannot assume a dict.
        properties = feature.get("properties")
        if not isinstance(properties, dict):
            values.append(None)
            continue
        present = present or column in properties
        values.append(properties.get(column))
    if all(value is None for value in values):
        # A column that exists but is null everywhere is a different problem
        # from a misspelled one, and only one of the two is worth retrying with
        # a different name.
        if present:
            raise ValueError(f"Column {column!r} is null in every feature")
        raise ValueError(f"Column {column!r} not found in any feature's properties")
    return values


# -- layer mutation -----------------------------------------------------------


def _reject_reserved_name(name: Any) -> None:
    """Refuse the basemap pseudo-id as a layer's display name.

    :func:`resolve_layer_ids` passes this sentinel straight through before it
    consults the layer list, so a layer wearing it would be unaddressable by
    name there — the swipe control would silently target the basemap instead of
    the layer. Enforced at creation as well as on rename, since a layer can
    acquire the name either way.

    Raises:
        ValueError: If *name* is the reserved pseudo-id.
    """
    if name is not None and str(name) == BASEMAP_LAYER_ID:
        raise ValueError(
            f"{BASEMAP_LAYER_ID!r} is reserved for the basemap and cannot name a layer"
        )


def add_layer(project: dict[str, Any], layer: dict[str, Any], *, index: int | None = None) -> str:
    """Insert a built layer into the project's draw order.

    Args:
        project: The project dict (mutated in place).
        layer: A layer dict from one of the ``geolibre.project`` builders.
        index: Draw-order position; appended (drawn on top) when omitted.

    Returns:
        The layer's id.

    Raises:
        ValueError: If the layer's name is the reserved basemap pseudo-id.
    """
    _reject_reserved_name(layer.get("name"))
    layers = layers_of(project)
    if index is None:
        layers.append(layer)
    else:
        layers.insert(max(0, min(len(layers), int(index))), layer)
    return str(layer["id"])


def remove_layer(project: dict[str, Any], ref: str) -> str:
    """Remove a layer by id or name.

    Any swipe control referencing the layer drops it from its side, so the
    saved project cannot carry a split pointing at a layer that is gone.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.

    Returns:
        The removed layer's id.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer.
    """
    layer = find_layer(project, ref)
    layers_of(project).remove(layer)
    layer_id = str(layer["id"])
    styles = project.get("styles")
    if isinstance(styles, dict):
        styles.pop(layer_id, None)
    _drop_swipe_reference(project, layer)
    _drop_layer_references(project, layer_id)
    return layer_id


def duplicate_layer(
    project: dict[str, Any],
    ref: str,
    *,
    name: str | None = None,
    index: int | None = None,
) -> dict[str, Any]:
    """Duplicate an existing layer, assigning it a fresh id.

    The copy is appended to the draw order (drawn on top) unless ``index`` is
    given. Any top-level ``project["styles"][source_id]`` entry is copied under
    the new layer id as well.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        name: Display name for the copy; defaults to ``"<source name> copy"``.
        index: Optional draw-order position; appended when omitted.

    Returns:
        A summary of the newly created layer copy.

    Raises:
        ValueError: If ``ref`` does not resolve to one layer, or ``name`` is
            blank or reserved.
    """
    source = find_layer(project, ref)
    if name is not None:
        cleaned = str(name).strip()
        if not cleaned:
            raise ValueError("layer name cannot be blank")
        target_name = cleaned
    else:
        target_name = f"{source.get('name', 'Layer')} copy"
    _reject_reserved_name(target_name)
    cloned = copy.deepcopy(source)
    old_id = str(source.get("id", ""))
    new_id = str(uuid.uuid4())
    cloned["id"] = new_id
    cloned["name"] = target_name
    add_layer(project, cloned, index=index)
    styles = project.get("styles")
    if isinstance(styles, dict) and old_id in styles:
        styles[new_id] = copy.deepcopy(styles[old_id])
    return layer_summary(cloned)


def _strip_layer_feature_properties(layer: dict[str, Any], fields: set[str]) -> None:
    """Remove materialized *fields* from inline GeoJSON feature properties on *layer*."""
    if not fields:
        return
    geojson = layer.get("geojson")
    features = geojson.get("features") if isinstance(geojson, dict) else None
    if not isinstance(features, list):
        return
    changed = False
    next_features: list[Any] = []
    for feature in features:
        props = feature.get("properties") if isinstance(feature, dict) else None
        if isinstance(props, dict) and any(field in props for field in fields):
            changed = True
            next_props = {key: value for key, value in props.items() if key not in fields}
            next_features.append({**feature, "properties": next_props})
        else:
            next_features.append(feature)
    if changed:
        layer["geojson"] = {**geojson, "features": next_features}


def _drop_layer_references(project: dict[str, Any], layer_id: str) -> None:
    """Scrub a removed layer id from every project part that references it.

    Covers bookmarks, story chapters, split views, overview map, surviving
    layer joins and attribute form value relations, dashboard widgets, Print
    Layout blocks, comments, legend config, selection, and identify targets.
    """
    _drop_dashboard_and_print_references(project, layer_id)
    if project.get("selectedLayerId") == layer_id:
        project["selectedLayerId"] = None
    comments = project.get("comments")
    if isinstance(comments, list):
        project["comments"] = [
            comment
            for comment in comments
            if not (
                isinstance(comment, dict)
                and isinstance(comment.get("anchor"), dict)
                and comment["anchor"].get("type") == "feature"
                and comment["anchor"].get("layerId") == layer_id
            )
        ]
    legend = project.get("legend")
    if isinstance(legend, dict):
        order = legend.get("order")
        if isinstance(order, list):
            legend["order"] = [value for value in order if value != layer_id]
        overrides = legend.get("overrides")
        if isinstance(overrides, dict):
            surviving_ids = {
                str(layer.get("id"))
                for layer in layers_of(project)
                if isinstance(layer, dict) and layer.get("id") is not None
            }
            legend["overrides"] = {
                key: value
                for key, value in overrides.items()
                if key in surviving_ids
                or (key.split("::", 1)[0] if isinstance(key, str) and "::" in key else key)
                != layer_id
            }
        custom_entries = legend.get("customEntries")
        if isinstance(custom_entries, dict):
            next_custom = {
                key: value
                for key, value in custom_entries.items()
                if (isinstance(key, str) and key.startswith("custom:")) or key != layer_id
            }
            if len(next_custom) != len(custom_entries):
                if next_custom:
                    legend["customEntries"] = next_custom
                else:
                    legend.pop("customEntries", None)
    interaction = project.get("interaction")
    if isinstance(interaction, dict) and "identify" in interaction:
        identify = interaction["identify"]
        if isinstance(identify, str) and identify != "all" and identify == layer_id:
            interaction["identify"] = None
        elif isinstance(identify, list):
            remaining = [value for value in identify if value != layer_id]
            if len(remaining) != len(identify):
                interaction["identify"] = remaining if remaining else None
    bookmarks = project.get("bookmarks")
    if isinstance(bookmarks, list):
        for bookmark in bookmarks:
            if not isinstance(bookmark, dict):
                continue
            extra = bookmark.get("extra")
            if isinstance(extra, dict) and isinstance(extra.get("visibleLayerIds"), list):
                extra["visibleLayerIds"] = [
                    value for value in extra["visibleLayerIds"] if value != layer_id
                ]
    story = project.get("storymap")
    chapters = story.get("chapters") if isinstance(story, dict) else None
    if isinstance(chapters, list):
        for chapter in chapters:
            if not isinstance(chapter, dict):
                continue
            for key in ("onChapterEnter", "onChapterExit"):
                entries = chapter.get(key)
                if isinstance(entries, list):
                    chapter[key] = [
                        entry
                        for entry in entries
                        if not (isinstance(entry, dict) and entry.get("layerId") == layer_id)
                    ]
    secondary_views = project.get("secondaryMapViews")
    if isinstance(secondary_views, list):
        for pane in secondary_views:
            if not isinstance(pane, dict):
                continue
            for key in ("layerVisibility", "layerStyles", "layerFilters"):
                per_layer = pane.get(key)
                if isinstance(per_layer, dict):
                    per_layer.pop(layer_id, None)
    overview_map = project.get("overviewMap")
    if isinstance(overview_map, dict) and isinstance(overview_map.get("layerIds"), list):
        overview_map["layerIds"] = [
            value for value in overview_map["layerIds"] if value != layer_id
        ]
    for surviving in layers_of(project):
        if not isinstance(surviving, dict):
            continue
        joins = surviving.get("joins")
        if isinstance(joins, list):
            removed_fields: set[str] = set()
            kept_joins: list[Any] = []
            retained_fields: set[str] = set()
            for entry in joins:
                if isinstance(entry, dict) and entry.get("joinLayerId") == layer_id:
                    added = entry.get("addedFields")
                    if isinstance(added, list):
                        removed_fields.update(col for col in added if isinstance(col, str))
                else:
                    kept_joins.append(entry)
                    if isinstance(entry, dict) and isinstance(entry.get("addedFields"), list):
                        retained_fields.update(
                            col for col in entry["addedFields"] if isinstance(col, str)
                        )
            if len(kept_joins) != len(joins):
                if kept_joins:
                    surviving["joins"] = kept_joins
                else:
                    surviving.pop("joins", None)
                _strip_layer_feature_properties(surviving, removed_fields - retained_fields)
        attr_form = surviving.get("attributeForm")
        form_fields = attr_form.get("fields") if isinstance(attr_form, dict) else None
        if isinstance(form_fields, list):
            for field_cfg in form_fields:
                if not isinstance(field_cfg, dict):
                    continue
                relation = field_cfg.get("valueRelation")
                if isinstance(relation, dict) and relation.get("layerId") == layer_id:
                    field_cfg.pop("valueRelation", None)


def _drop_swipe_reference(project: dict[str, Any], layer: dict[str, Any]) -> None:
    """Remove a layer's ids from the swipe control's two sides.

    Mirrors `_expand_swipe_side`: whatever that adds to a side, this takes back
    out, so removing a layer cannot leave a derived style layer id behind.
    """
    plugins = project.get("plugins")
    settings = plugins.get("settings") if isinstance(plugins, dict) else None
    swipe = settings.get(_project.SWIPE_PLUGIN_ID) if isinstance(settings, dict) else None
    if not isinstance(swipe, dict):
        return
    dropped = {str(layer.get("id", "")), *_style_layer_ids(layer)}
    for side in ("leftLayers", "rightLayers"):
        ids = swipe.get(side)
        if isinstance(ids, list):
            swipe[side] = [value for value in ids if value not in dropped]


def update_layer(
    project: dict[str, Any],
    ref: str,
    *,
    name: str | None = None,
    visible: bool | None = None,
    opacity: float | None = None,
    index: int | None = None,
) -> dict[str, Any]:
    """Change a layer's identity, visibility, or draw order.

    Only the arguments you pass are applied; the rest are left alone.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        name: New display name.
        visible: New visibility.
        opacity: New opacity, clamped to ``[0, 1]``.
        index: New draw-order position, clamped to the layer list's bounds.

    Returns:
        A summary of the updated layer.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            ``name`` is the reserved basemap pseudo-id.
    """
    layer = find_layer(project, ref)
    if name is not None:
        _reject_reserved_name(name)
        layer["name"] = str(name)
    if visible is not None:
        layer["visible"] = bool(visible)
    if opacity is not None:
        layer["opacity"] = min(1.0, max(0.0, _finite(opacity, "opacity")))
    if index is not None:
        layers = layers_of(project)
        layers.remove(layer)
        layers.insert(max(0, min(len(layers), int(index))), layer)
    return layer_summary(layer)


def apply_style(project: dict[str, Any], ref: str, style: dict[str, Any]) -> dict[str, Any]:
    """Merge style overrides into a layer's existing style.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        style: Style keys to set (e.g. ``{"fillColor": "#ff0000"}``). Keys not
            mentioned keep their current values.

    Returns:
        The layer's full style after the merge.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            ``style`` is not a mapping.
    """
    if not isinstance(style, dict):
        raise ValueError(f"style must be an object of style keys, got {type(style).__name__}")
    layer = find_layer(project, ref)
    layer_id = str(layer.get("id", ""))
    styles = project.get("styles")
    top_level = styles.get(layer_id) if isinstance(styles, dict) else None
    current = layer.get("style")
    merged = (
        dict(current) if isinstance(current, dict) else copy.deepcopy(_project.DEFAULT_LAYER_STYLE)
    )
    if isinstance(top_level, dict):
        merged.update(top_level)
    merged.update(style)
    layer["style"] = merged
    if isinstance(styles, dict) and layer_id in styles:
        styles[layer_id] = copy.deepcopy(merged)
    return merged


def set_popup(
    project: dict[str, Any],
    ref: str,
    fields: Any = None,
    *,
    click: bool | None = None,
    hover: bool | None = None,
    title: str | None = None,
    title_expression: str | None = None,
    body_expression: str | None = None,
    show_feature_id: bool | None = None,
    max_width: int | None = None,
    image_height: int | None = None,
    tooltip: Any = None,
    merge: bool = False,
) -> dict[str, Any]:
    """Configure what a layer shows when a feature is clicked or hovered.

    A layer with no popup config keeps the app's default: the layer name as the
    heading, then every visible property as a key/value row, and no hover
    tooltip. Configuring one narrows and formats that -- see
    :func:`geolibre.project.popup_config` for the field vocabulary.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        fields: The fields to show and their order; property names and/or
            :func:`geolibre.project.popup_field` mappings.
        click: ``False`` suppresses the click popup.
        hover: ``True`` shows a hover tooltip built from the ``hover`` fields.
        title: Property whose value titles the popup.
        title_expression: MapLibre expression source producing the title.
        body_expression: MapLibre expression source producing the popup body.
        show_feature_id: ``False`` drops the synthetic ``id`` row.
        max_width: Widest the click popup may draw, in CSS pixels.
        image_height: Tallest an ``"image"`` field may draw, in CSS pixels.
        tooltip: Hover shorthand -- a property name, a sequence of names,
            ``True`` to flag every configured field, or ``False`` to turn the
            tooltip off.
        merge: Merge into the layer's existing popup config instead of
            replacing it, so a tooltip can be added without restating the
            fields.

    Returns:
        The layer's popup config after the change.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            the popup specification is unusable.
    """
    layer = find_layer(project, ref)
    config = _project.popup_config(
        fields,
        click=click,
        hover=hover,
        title=title,
        title_expression=title_expression,
        body_expression=body_expression,
        show_feature_id=show_feature_id,
        max_width=max_width,
        image_height=image_height,
    )
    if merge:
        current = layer.get("popup")
        if isinstance(current, dict):
            config = {**copy.deepcopy(current), **config}
    # Apply the tooltip shorthand after the merge so `merge=True` can flag a
    # field the existing config already carries rather than appending a
    # duplicate entry for it.
    config = _project.apply_tooltip(config, tooltip)
    layer["popup"] = config
    return config


def clear_popup(project: dict[str, Any], ref: str) -> dict[str, Any]:
    """Drop a layer's popup config, restoring the app's default popup.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.

    Returns:
        A summary of the updated layer.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer.
    """
    layer = find_layer(project, ref)
    layer.pop("popup", None)
    return layer_summary(layer)


def set_layer_metadata(
    project: dict[str, Any],
    ref: str,
    *,
    merge: bool = False,
    **fields: Any,
) -> dict[str, Any] | None:
    """Set a layer's descriptive (catalog) metadata.

    This is what the app's layer Metadata dialog edits and exports as a STAC
    Item: title, abstract, keywords, license, attribution, contact, lineage,
    temporal extent and links. See :func:`geolibre.project.layer_metadata`.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        merge: Keep the layer's existing fields that ``fields`` does not name,
            instead of replacing the whole block.
        **fields: Keyword arguments of :func:`geolibre.project.layer_metadata`
            (``title``, ``abstract``, ``keywords``, ``license``,
            ``attribution``, ``contact``, ``lineage``, ``temporal_extent``,
            ``links``).

    Returns:
        The layer's metadata block after the change, or ``None`` when it ended
        up empty (and was removed).

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, a
            field name is unknown, or a value fails validation.
    """
    unknown = sorted(set(fields) - set(_METADATA_FIELD_KEYS))
    if unknown:
        raise ValueError(f"unknown layer metadata field(s): {', '.join(unknown)}")
    layer = find_layer(project, ref)
    built = _project.layer_metadata(**fields) or {}
    if merge:
        current = _project.normalize_layer_metadata(layer.get("descriptiveMetadata")) or {}
        # The keys the caller named replace the stored ones -- including a key
        # passed as blank, which clears it.
        named = {_METADATA_FIELD_KEYS[name] for name in fields}
        built = {
            **{key: value for key, value in current.items() if key not in named},
            **built,
        }
    metadata = _project.normalize_layer_metadata(built)
    if metadata is None:
        layer.pop("descriptiveMetadata", None)
    else:
        layer["descriptiveMetadata"] = metadata
    return copy.deepcopy(metadata)


#: Keyword argument of :func:`set_layer_metadata` -> stored camelCase key.
_METADATA_FIELD_KEYS = {
    "title": "title",
    "abstract": "abstract",
    "keywords": "keywords",
    "license": "license",
    "attribution": "attribution",
    "contact": "contact",
    "lineage": "lineage",
    "temporal_extent": "temporalExtent",
    "links": "links",
}


def clear_layer_metadata(project: dict[str, Any], ref: str) -> dict[str, Any]:
    """Drop a layer's descriptive metadata.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.

    Returns:
        A summary of the updated layer.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer.
    """
    layer = find_layer(project, ref)
    layer.pop("descriptiveMetadata", None)
    return layer_summary(layer)


def build_choropleth_style(
    values: list[Any],
    column: str,
    *,
    class_count: int = 5,
    colormap: str = "viridis",
    scheme: str = "equal-interval",
) -> dict[str, Any]:
    """Build the ``vectorStyle*`` keys for a graduated (choropleth) symbology.

    Mirrors what the app's Style panel writes for a graduated fill, so a
    classification computed here renders the same as one built in the UI.

    Args:
        values: The column's raw values across the features.
        column: The feature property being classified.
        class_count: Number of classes (clamped to 2-12 by the stop builder).
        colormap: A ramp name from :data:`geolibre.color_ramp.VECTOR_COLOR_RAMPS`.
        scheme: ``"equal-interval"`` or ``"quantile"``.

    Returns:
        A style fragment to merge into a layer's style.

    Raises:
        ValueError: If no value is numeric, or ``scheme`` is unsupported.
    """
    if not any(_is_finite_number(value) for value in values):
        raise ValueError(
            f"Column {column!r} must contain at least one numeric value for a graduated choropleth"
        )
    stops = graduated_stops(
        values,
        class_count=class_count,
        color_ramp=colormap,
        classification_scheme=scheme,
    )
    return {
        "vectorStyleMode": "graduated",
        "vectorStyleProperty": column,
        "vectorStyleClassCount": min(12, max(2, int(class_count))),
        "vectorStyleColorRamp": colormap,
        "vectorStyleClassificationScheme": scheme,
        "vectorStyleStops": stops,
    }


def _is_finite_number(value: Any) -> bool:
    """Return True when *value* coerces to a finite float (mirrors isFinite)."""
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError):
        return False


def classify_layer(
    project: dict[str, Any],
    ref: str,
    column: str,
    *,
    class_count: int = 5,
    colormap: str = "viridis",
    scheme: str = "equal-interval",
) -> dict[str, Any]:
    """Symbolize an inlined GeoJSON layer as a choropleth on one column.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        column: The numeric feature property to classify.
        class_count: Number of classes.
        colormap: A ramp name.
        scheme: ``"equal-interval"`` or ``"quantile"``.

    Returns:
        The computed ``vectorStyle*`` fragment.

    Raises:
        ValueError: If the layer has no inlined GeoJSON, the column is missing
            or non-numeric, or ``scheme`` is unsupported.
    """
    layer = find_layer(project, ref)
    values = column_values(layer, column)
    fragment = build_choropleth_style(
        values,
        column,
        class_count=class_count,
        colormap=colormap,
        scheme=scheme,
    )
    apply_style(project, str(layer["id"]), fragment)
    return fragment


def classify_bivariate_layer(
    project: dict[str, Any],
    ref: str,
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
    """Symbolize an inlined GeoJSON layer as a 3x3 or 4x4 bivariate choropleth.

    Computes axis breaks and a MapLibre ``case`` expression matching
    ``classifyBivariateFeatures`` in ``@geolibre/core``, applies the expression
    via ``vectorStyleMode="expression"``, and stores the structured bivariate
    specification under ``layer["metadata"]["bivariateStyle"]``.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        x_field: Numeric feature property for the horizontal (X) axis.
        y_field: Numeric feature property for the vertical (Y) axis.
        grid_size: ``3`` (3x3) or ``4`` (4x4).
        method: ``"quantile"`` or ``"equal-interval"``.
        palette: Curated 3x3 palette id (``"stevens-pink-blue"``,
            ``"joshua-purple-teal"``, ``"brown-blue"``, ``"viridian-gold"``).
        x_label: Optional display label for the X axis legend.
        y_label: Optional display label for the Y axis legend.
        missing_color: Hex color for features with missing/non-numeric values.

    Returns:
        Dict containing ``style``, ``bivariate`` metadata, and ``colorExpression``.
    """
    layer = find_layer(project, ref)
    features = _layer_features(layer)
    if features is None:
        raise ValueError(
            f"Layer {layer.get('name', ref)!r} has no inline GeoJSON features to classify"
        )
    built = _project.build_bivariate_style(
        features,
        x_field,
        y_field,
        grid_size=grid_size,
        method=method,
        palette=palette,
        x_label=x_label,
        y_label=y_label,
        missing_color=missing_color,
    )
    apply_style(project, str(layer["id"]), built["style"])
    metadata = layer.get("metadata")
    if not isinstance(metadata, dict):
        metadata = {}
        layer["metadata"] = metadata
    metadata["bivariateStyle"] = copy.deepcopy(built["bivariate"])
    return built


# -- camera and basemap -------------------------------------------------------


_RENDERERS = frozenset({"maplibre", "cesium", "mapbox", "arcgis"})
_PROJECTIONS = frozenset({"globe", "mercator"})


def set_projection(project: dict[str, Any], projection: str) -> str:
    """Set the persisted map projection (``"globe"`` or ``"mercator"``).

    Args:
        project: The project dict (mutated in place).
        projection: ``"globe"`` or ``"mercator"``.

    Returns:
        The validated projection name.

    Raises:
        ValueError: If ``projection`` is not ``"globe"`` or ``"mercator"``.
    """
    if not isinstance(projection, str) or projection not in _PROJECTIONS:
        raise ValueError(f"projection must be 'globe' or 'mercator', got {projection!r}")
    preferences = project.get("preferences")
    if not isinstance(preferences, dict):
        preferences = {}
        project["preferences"] = preferences
    map_prefs = preferences.get("map")
    if not isinstance(map_prefs, dict):
        map_prefs = {}
        preferences["map"] = map_prefs
    map_prefs["projection"] = projection
    return projection


def _is_renderer(value: Any) -> bool:
    """Whether ``value`` names a supported renderer (a non-string is never one)."""
    return isinstance(value, str) and value in _RENDERERS


def secondary_panes(project: dict[str, Any]) -> list[dict[str, Any]]:
    """Return ``secondaryMapViews`` validated as a list of renderable panes.

    Args:
        project: The project dict.

    Returns:
        The pane list (empty when the project has none).

    Raises:
        ValueError: If the field is not a list of pane objects carrying a
            unique string ``id`` and, when present, a ``maplibre``/``cesium``/``mapbox``/
            ``arcgis`` ``viewKind`` (an omitted ``viewKind`` means ``maplibre``), e.g.
            from a hand-edited project file.
    """
    panes = project.get("secondaryMapViews", [])
    if not isinstance(panes, list) or any(
        not isinstance(p, dict)
        or not isinstance(p.get("id"), str)
        or not _is_renderer(p.get("viewKind", "maplibre"))
        for p in panes
    ):
        raise ValueError(
            "secondaryMapViews must be a list of pane objects with an id "
            "and a maplibre, cesium, mapbox, or arcgis viewKind"
        )
    if len({p["id"] for p in panes}) != len(panes):
        raise ValueError("secondaryMapViews pane ids must be unique")
    return panes


def set_renderer(project: dict[str, Any], renderer: str, *, pane_id: str | None = None) -> str:
    """Select ``maplibre``, ``cesium``, ``mapbox``, or ``arcgis`` for the primary map or a pane."""
    if not _is_renderer(renderer):
        raise ValueError("renderer must be maplibre, cesium, mapbox, or arcgis")
    if pane_id is None:
        project["primaryRenderer"] = renderer
    else:
        pane = next((p for p in secondary_panes(project) if p["id"] == pane_id), None)
        if pane is None:
            raise ValueError(f"Unknown pane: {pane_id}")
        pane["viewKind"] = renderer
    return renderer


def set_map_layout(
    project: dict[str, Any],
    rows: int,
    cols: int,
    *,
    view_kinds: list[str] | None = None,
    sync_view: bool = True,
) -> list[dict[str, Any]]:
    """Set a 1–4 row/column grid. ``view_kinds`` lists every pane, primary first."""
    if any(isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= 4 for v in (rows, cols)):
        raise ValueError("rows and cols must be integers between 1 and 4")
    count = rows * cols
    if view_kinds is not None and (
        len(view_kinds) != count or not all(_is_renderer(k) for k in view_kinds)
    ):
        raise ValueError(
            "view_kinds must contain one maplibre, cesium, mapbox, or arcgis renderer per pane"
        )
    panes = copy.deepcopy(secondary_panes(project)[: count - 1])
    while len(panes) < count - 1:
        panes.append(
            {
                "id": str(uuid.uuid4()),
                "view": copy.deepcopy(project.get("mapView", _project.default_map_view())),
                "layerVisibility": {},
            }
        )
    if view_kinds is not None:
        set_renderer(project, view_kinds[0])
        for pane, kind in zip(panes, view_kinds[1:]):
            pane["viewKind"] = kind
    project["mapLayout"] = {"rows": rows, "cols": cols, "syncView": bool(sync_view)}
    project["secondaryMapViews"] = panes
    return panes


# Mirrors DEFAULT_OVERVIEW_MAP_CONFIG and the OVERVIEW_MAP_*_BOUNDS in
# packages/core/src/types/view.ts.
_OVERVIEW_MAP_DEFAULTS: dict[str, Any] = {
    "visible": False,
    "collapsed": False,
    "position": "bottom-left",
    "width": 250,
    "height": 180,
    "zoomOffset": -4,
    "datasetMode": "same",
    "layerIds": [],
}
_OVERVIEW_MAP_BOUNDS = {"width": (140, 600), "height": (100, 480), "zoom_offset": (-12, 4)}


def set_overview_map(
    project: dict[str, Any],
    *,
    visible: bool = True,
    collapsed: bool | None = None,
    position: str | None = None,
    width: int | None = None,
    height: int | None = None,
    zoom_offset: float | None = None,
    layers: str | Iterable[str] | None = None,
    basemap: str | None = None,
) -> dict[str, Any]:
    """Configure the overview map, the small locator map in a corner of the map.

    Each call shows the map unless ``visible`` is ``False``. Settings left at
    ``None`` keep their saved value, or the app's default when the project has no
    overview map yet.

    Args:
        project: The project dict (mutated in place).
        visible: Whether the overview map is shown.
        collapsed: Whether it opens folded to its corner button.
        position: One of :data:`CONTROL_POSITIONS`.
        width: Width in pixels, 140 to 600.
        height: Height in pixels, 100 to 480.
        zoom_offset: Zoom levels relative to the main map, -12 to 4. Negative
            values show a wider area.
        layers: ``"same"`` for the main map's visible layers, ``"none"`` for the
            basemap alone, or a list of layer ids or names, which are drawn even
            when they are hidden on the main map.
        basemap: A basemap name or style URL, or ``"same"`` to follow the
            project's basemap.

    Returns:
        The project's ``overviewMap`` after the change.

    Raises:
        ValueError: If a setting is invalid or a layer reference matches no
            layer or several.
    """
    saved = project.get("overviewMap")
    config = copy.deepcopy(_OVERVIEW_MAP_DEFAULTS)
    if isinstance(saved, dict):
        config.update(copy.deepcopy(saved))
    config["visible"] = bool(visible)
    if collapsed is not None:
        config["collapsed"] = bool(collapsed)
    if position is not None:
        if position not in CONTROL_POSITIONS:
            raise ValueError(
                f"position must be one of {sorted(CONTROL_POSITIONS)}, got {position!r}"
            )
        config["position"] = position
    for field, key, value in (
        ("width", "width", width),
        ("height", "height", height),
        ("zoom_offset", "zoomOffset", zoom_offset),
    ):
        if value is None:
            continue
        number = _finite(value, field)
        low, high = _OVERVIEW_MAP_BOUNDS[field]
        if not low <= number <= high:
            raise ValueError(f"{field} must be between {low} and {high}, got {value!r}")
        config[key] = number if key == "zoomOffset" else round(number)
    if isinstance(layers, str):
        if layers not in ("same", "none"):
            raise ValueError(f"layers must be 'same', 'none', or a list of layers, got {layers!r}")
        config["datasetMode"] = "same" if layers == "same" else "basemap"
        config["layerIds"] = []
    elif layers is not None:
        ids = [str(find_layer(project, ref)["id"]) for ref in layers]
        config["datasetMode"] = "custom"
        config["layerIds"] = list(dict.fromkeys(ids))
    if basemap == "same":
        config.pop("basemapStyleUrl", None)
    elif basemap is not None:
        config["basemapStyleUrl"] = resolve_basemap(basemap)
    project["overviewMap"] = config
    return config


def set_view(
    project: dict[str, Any],
    *,
    center: Iterable[float] | None = None,
    zoom: float | None = None,
    bearing: float | None = None,
    pitch: float | None = None,
) -> dict[str, Any]:
    """Set the saved camera the project opens at.

    Args:
        project: The project dict (mutated in place).
        center: ``[lng, lat]``.
        zoom: Zoom level, clamped to ``[0, 24]``.
        bearing: Rotation in degrees.
        pitch: Tilt in degrees, clamped to ``[0, 85]``.

    Note:
        Setting ``center`` or ``zoom`` clears any ``bbox`` a previous
        :func:`fit_bounds` recorded, since it no longer describes the camera.

    Returns:
        The project's ``mapView`` after the change.

    Raises:
        ValueError: If ``center`` is not a 2-element ``[lng, lat]``, or any
            value is not finite.
    """
    view = project.get("mapView")
    if not isinstance(view, dict):
        view = _project.default_map_view()
        project["mapView"] = view
    if center is not None:
        coords = [float(value) for value in center]
        if len(coords) != 2 or not all(math.isfinite(value) for value in coords):
            raise ValueError("center must be a [lng, lat] sequence of exactly 2 finite numbers")
        view["center"] = coords
    if zoom is not None:
        view["zoom"] = min(24.0, max(0.0, _finite(zoom, "zoom")))
    if center is not None or zoom is not None:
        # `bbox` is recorded by fit_bounds to describe the camera it computed.
        # Moving the camera by hand leaves it describing a different extent, and
        # the app reads it (the status bar's BBox readout), so drop it rather
        # than persist a stale one. Bearing and pitch do not change the extent.
        view.pop("bbox", None)
    if bearing is not None:
        view["bearing"] = _finite(bearing, "bearing")
    if pitch is not None:
        view["pitch"] = min(85.0, max(0.0, _finite(pitch, "pitch")))
    return view


# The viewport the bbox fit assumes. The app sizes the map to its container, so
# the true value is only known at runtime; this is a typical desktop map pane and
# keeps the computed zoom within about half a level of what the app settles on.
_FIT_VIEWPORT = (1024, 768)
_FIT_PADDING_PX = 40
_TILE_SIZE = 512


def fit_bounds(
    project: dict[str, Any],
    bbox: Iterable[float],
    *,
    padding: int = _FIT_PADDING_PX,
) -> dict[str, Any]:
    """Frame a bounding box by computing a center and zoom for it.

    The saved project records a center/zoom, not a bbox to fit: the app applies
    ``mapView.center``/``zoom`` verbatim when it opens a project and never fits
    the stored ``bbox``. So this resolves the box to a camera here, using an
    assumed viewport (see ``_FIT_VIEWPORT``), and records the box alongside it
    for reference. The result is approximate by construction; expect the app's
    own "zoom to layer" to land within roughly half a zoom level.

    Args:
        project: The project dict (mutated in place).
        bbox: ``[min_lng, min_lat, max_lng, max_lat]``. Per RFC 7946 section
            5.2, ``min_lng > max_lng`` means the box crosses the antimeridian
            (Fiji is ``[170, -20, -170, -10]``) and is framed as such.
        padding: Pixels of margin to leave around the box.

    Returns:
        The project's ``mapView`` after the change.

    Raises:
        ValueError: If the box is not 4 finite numbers, has its latitudes
            inverted, or falls outside the Web Mercator latitude limits.
    """
    box = [float(value) for value in bbox]
    if len(box) != 4:
        raise ValueError("bbox must be [min_lng, min_lat, max_lng, max_lat]")
    if not all(math.isfinite(value) for value in box):
        raise ValueError(f"bbox must be finite numbers, got {box}")
    min_lng, min_lat, max_lng, max_lat = box
    if min_lat > max_lat:
        raise ValueError(f"bbox is inverted: {box}")
    if not (-85.051129 <= min_lat and max_lat <= 85.051129):
        raise ValueError(f"bbox latitudes must lie within +/-85.051129 (Web Mercator), got {box}")
    # RFC 7946 section 5.2: a box crossing the antimeridian is written with
    # min_lng > max_lng, so Fiji is [170, -20, -170, -10] rather than an error.
    # Its longitude span wraps through 180, and the center follows it out past
    # the meridian and back into [-180, 180].
    lng_span = (max_lng - min_lng) % 360 if min_lng > max_lng else max_lng - min_lng
    center_lng = min_lng + lng_span / 2
    if center_lng > 180:
        center_lng -= 360

    width, height = _FIT_VIEWPORT
    usable_width = max(1, width - 2 * padding)
    usable_height = max(1, height - 2 * padding)
    # Web Mercator world fractions spanned by the box, at zoom 0.
    lng_fraction = lng_span / 360
    lat_fraction = abs(_mercator_y(max_lat) - _mercator_y(min_lat))
    # A degenerate (point) box has no extent to fit; fall back to a close-in
    # zoom rather than dividing by zero.
    zoom_candidates = [
        math.log2(usable / (_TILE_SIZE * fraction))
        for usable, fraction in ((usable_width, lng_fraction), (usable_height, lat_fraction))
        if fraction > 0
    ]
    zoom = min(zoom_candidates) if zoom_candidates else 14.0
    view = set_view(
        project,
        center=[
            center_lng,
            _inverse_mercator_y((_mercator_y(min_lat) + _mercator_y(max_lat)) / 2),
        ],
        zoom=zoom,
    )
    view["bbox"] = box
    return view


def _mercator_y(lat: float) -> float:
    """Project a latitude to its Web Mercator world fraction in ``[0, 1]``."""
    sin_lat = math.sin(math.radians(lat))
    return 0.5 - math.log((1 + sin_lat) / (1 - sin_lat)) / (4 * math.pi)


def _inverse_mercator_y(y: float) -> float:
    """Invert :func:`_mercator_y` back to a latitude in degrees."""
    return math.degrees(2 * math.atan(math.exp((0.5 - y) * 2 * math.pi)) - math.pi / 2)


def set_basemap(project: dict[str, Any], basemap: str) -> str:
    """Set the project's background basemap style.

    Args:
        project: The project dict (mutated in place).
        basemap: A known basemap name (see :data:`geolibre.basemaps.BASEMAPS`)
            or a MapLibre style JSON URL.

    Returns:
        The resolved style URL.

    Raises:
        ValueError: If the name is unknown and the value is not a URL.
    """
    url = resolve_basemap(basemap)
    project["basemapStyleUrl"] = url
    return url


def basemap_catalog() -> dict[str, str]:
    """Return the named basemaps, mapping friendly name to style URL."""
    return dict(BASEMAPS)


def color_ramp_names() -> list[str]:
    """Return the color-ramp names accepted for choropleths and colorbars."""
    return list(VECTOR_COLOR_RAMPS)


# -- map controls -------------------------------------------------------------


def set_point_cloud_classes(
    project: dict[str, Any], classes: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Set the point cloud annotator's custom classes (its label schema).

    Replaces the custom classes and keeps the saved point labels, instance ids
    and 3D boxes. The annotator applies them when the project opens, so the
    LiDAR layer draws those codes in their colour and names them in its
    legend, and the classes can be assigned from the annotator's panel.

    Args:
        project: The project dict (mutated in place).
        classes: ``{"code", "name", "color"}`` dicts; see
            :func:`geolibre.project.point_cloud_class_schema`. An empty list
            clears them.

    Returns:
        The validated classes as saved.

    Raises:
        ValueError: For an invalid class.
    """
    schema = _project.point_cloud_class_schema(classes)
    plugins = _project.ensure_plugins_block(project)
    current = plugins["settings"].get(_project.POINT_CLOUD_ANNOTATION_PLUGIN_ID)
    state = dict(current) if isinstance(current, dict) else {}
    state.setdefault("version", 1)
    state.setdefault("sources", [])
    state.setdefault("cuboids", [])
    state["customClasses"] = schema
    # The annotator restores its state whether or not its panel is open, so
    # the classes apply without opening the panel.
    _project.set_plugin_state(
        project, _project.POINT_CLOUD_ANNOTATION_PLUGIN_ID, state, activate=False
    )
    return schema


def lidar_source_urls(project: dict[str, Any]) -> list[str]:
    """The URLs of the project's LiDAR point cloud layers.

    Args:
        project: The project dict.

    Returns:
        Each LiDAR layer's source URL, in layer order.
    """
    urls: list[str] = []
    for layer in layers_of(project):
        source = layer.get("source")
        if (
            isinstance(source, dict)
            and source.get("type") == "lidar"
            and isinstance(source.get("url"), str)
        ):
            urls.append(source["url"])
    return urls


def merge_point_labels(
    project: dict[str, Any],
    url: str,
    labels: dict[str, dict[int, int]],
    instances: dict[str, dict[int, int]] | None = None,
) -> int:
    """Merge point labels into the annotator's saved state for one source.

    New edits override any saved edit for the same point; other saved labels,
    boxes, vectors and custom classes are kept.

    Args:
        project: The project dict (mutated in place).
        url: The point cloud's source URL (its LiDAR layer's URL).
        labels: Node key -> {index within node: class}.
        instances: Node key -> {index within node: instance id}, optional.

    Returns:
        How many point edits were merged.
    """
    from . import pointcloud as _pointcloud

    plugins = _project.ensure_plugins_block(project)
    current = plugins["settings"].get(_project.POINT_CLOUD_ANNOTATION_PLUGIN_ID)
    state = dict(current) if isinstance(current, dict) else {}
    state.setdefault("version", 1)
    state.setdefault("cuboids", [])

    def merge(key: str, edits_by_node: dict[str, dict[int, int]], wide: bool) -> None:
        entries = [entry for entry in state.get(key) or [] if isinstance(entry, dict)]
        entry = next((item for item in entries if item.get("url") == url), None)
        if entry is None:
            entry = {"url": url, "nodes": {}}
            entries.append(entry)
        nodes = dict(entry.get("nodes") or {})
        for node_key, edits in edits_by_node.items():
            existing: dict[int, int] = {}
            if isinstance(nodes.get(node_key), str):
                try:
                    existing = _project._decode_point_label_node_sized(
                        nodes[node_key], _project.MAX_POINT_LABEL_NODE_BYTES, wide
                    )[0]
                except ValueError:
                    existing = {}
            existing.update(edits)
            nodes[node_key] = _pointcloud.encode_point_label_node(existing, wide=wide)
        entry["nodes"] = nodes
        state[key] = entries

    merge("sources", labels, wide=False)
    if instances:
        merge("instances", instances, wide=True)
    _project.set_plugin_state(
        project, _project.POINT_CLOUD_ANNOTATION_PLUGIN_ID, state, activate=False
    )
    return sum(len(edits) for edits in labels.values()) + sum(
        len(edits) for edits in (instances or {}).values()
    )


def merge_components_state(
    project: dict[str, Any],
    key: str,
    entry_state_builder: Callable[[Any], dict[str, Any]],
) -> None:
    """Merge one feature's state into the Components plugin settings.

    The Components plugin (legend / colorbar / html) stores all its features
    under a single settings blob keyed by feature name, so a new legend must be
    merged in without dropping an existing colorbar (and vice versa).

    Args:
        project: The project dict (mutated in place).
        key: The feature key (``"legend"`` or ``"colorbar"``).
        entry_state_builder: Called with the feature's current state (or
            ``None``) and returns its new state.
    """
    plugins = _project.ensure_plugins_block(project)
    current = plugins["settings"].get(_project.COMPONENTS_PLUGIN_ID)
    components = dict(current) if isinstance(current, dict) else {}
    components[key] = entry_state_builder(components.get(key))
    # The legend/colorbar restore from their settings blob alone, so the plugin
    # is configured but not added to activePluginIds (activating it would also
    # mount the full Components toolbar).
    _project.set_plugin_state(project, _project.COMPONENTS_PLUGIN_ID, components, activate=False)


def add_legend(
    project: dict[str, Any],
    title: str | None = None,
    *,
    legend_dict: dict[str, str] | None = None,
    labels: list[str] | None = None,
    colors: list[str] | None = None,
    builtin: str | None = None,
    position: str = "bottom-left",
    shape: str = "square",
) -> dict[str, Any]:
    """Add a legend control to the project.

    Supply the entries exactly one of three ways: a built-in preset
    (``builtin``), a ``{label: color}`` mapping (``legend_dict``), or parallel
    ``labels`` and ``colors`` lists. Each call adds another legend.

    Args:
        project: The project dict (mutated in place).
        title: Legend title. Defaults to ``"Legend"``, or the preset's title
            when ``builtin`` is given without one.
        legend_dict: A mapping of label to CSS color (order preserved).
        labels: Item labels, paired position-wise with ``colors``.
        colors: Item CSS colors, paired position-wise with ``labels``.
        builtin: A preset name (e.g. ``"nlcd"``, ``"esa_worldcover"``).
        position: One of :data:`CONTROL_POSITIONS`.
        shape: Swatch shape for every item; one of :data:`LEGEND_SHAPES`.

    Returns:
        The legend entry that was added.

    Raises:
        ValueError: If no entries are supplied, several sources are combined,
            ``labels``/``colors`` lengths differ, or ``position``/``shape``/
            ``builtin`` is invalid.
    """
    if position not in CONTROL_POSITIONS:
        raise ValueError(f"position must be one of {sorted(CONTROL_POSITIONS)}, got {position!r}")
    if shape not in LEGEND_SHAPES:
        raise ValueError(f"shape must be one of {sorted(LEGEND_SHAPES)}, got {shape!r}")

    # The three ways to supply entries are mutually exclusive; reject a
    # combination rather than silently letting one win by check order.
    sources = (
        builtin is not None,
        legend_dict is not None,
        labels is not None or colors is not None,
    )
    if sum(sources) > 1:
        raise ValueError(
            "Provide legend entries via exactly one of: builtin=, "
            "legend_dict=, or labels= and colors=."
        )

    pairs: list[tuple[str, str]]
    if builtin is not None:
        preset = get_builtin_legend(builtin)
        pairs = list(preset["items"])
        if title is None:
            title = preset["title"]
    elif legend_dict is not None:
        pairs = [(str(label), str(color)) for label, color in legend_dict.items()]
    elif labels is not None or colors is not None:
        if labels is None or colors is None:
            raise ValueError("labels and colors must be provided together")
        if len(labels) != len(colors):
            raise ValueError(
                f"labels and colors must have the same length ({len(labels)} != {len(colors)})"
            )
        pairs = [(str(label), str(color)) for label, color in zip(labels, colors)]
    else:
        raise ValueError(
            "Provide legend entries via builtin=, legend_dict=, or labels= and colors=."
        )
    if not pairs:
        raise ValueError("Legend has no items")

    items = [{"label": label, "color": color, "shape": shape} for label, color in pairs]
    entry = _project.legend_gui_entry(title or "Legend", items, position)
    merge_components_state(
        project,
        "legend",
        lambda existing: _project.legend_gui_state(entry, existing=existing),
    )
    return entry


def set_map_legend(
    project: dict[str, Any],
    title: str | None = None,
    *,
    position: str | None = None,
    group_by_layer: bool | None = None,
    visible: bool | None = None,
    collapsed: bool | None = None,
) -> dict[str, Any]:
    """Show the map legend, the panel behind the app's Controls -> Legend.

    Unlike :func:`add_legend`, which draws hand-written entries, the map legend
    derives its rows from each visible layer's symbology (graduated classes,
    categories, heatmap ramps, ...), so it stays in step with the layers
    without restating their colors. A project has one; calling this again
    updates it and keeps any item order, label overrides, and custom entries
    already saved on it.

    Args:
        project: The project dict (mutated in place).
        title: Heading drawn above the entries. Keeps the current one (the
            app default is ``"Legend"``) when omitted.
        position: Map corner, one of :data:`CONTROL_POSITIONS`. Keeps the
            current one (the app default is ``"top-left"``) when omitted.
        group_by_layer: Group each layer's classes under a layer heading. Keeps
            the current setting (the app default groups) when omitted.
        visible: Whether the on-map panel is open. Keeps the current state
            when omitted, and opens it when the project has no legend yet.
        collapsed: Whether the open panel is collapsed to its header bar.
            Keeps the current state when omitted.

    Returns:
        The project's legend config.

    Raises:
        ValueError: If ``position`` is not a map corner.
    """
    if position is not None and position not in CONTROL_POSITIONS:
        raise ValueError(f"position must be one of {sorted(CONTROL_POSITIONS)}, got {position!r}")
    existing = project.get("legend")
    if visible is None and not isinstance(existing, dict):
        visible = True
    legend: dict[str, Any] = dict(existing) if isinstance(existing, dict) else {}
    legend.setdefault("title", "Legend")
    legend.setdefault("groupByLayer", True)
    legend.setdefault("order", [])
    legend.setdefault("overrides", {})
    if title is not None:
        legend["title"] = str(title)
    if group_by_layer is not None:
        legend["groupByLayer"] = bool(group_by_layer)
    if position is not None:
        legend["panelPosition"] = position
    # The app persists these two flags only when set (normalizeLegendConfig).
    for key, flag in (("panelVisible", visible), ("panelCollapsed", collapsed)):
        if flag is None:
            continue
        if flag:
            legend[key] = True
        else:
            legend.pop(key, None)
    project["legend"] = legend
    return legend


def add_colorbar(
    project: dict[str, Any],
    *,
    colormap: str = "viridis",
    vmin: float = 0.0,
    vmax: float = 1.0,
    label: str = "",
    units: str = "",
    colors: list[str] | None = None,
    orientation: str = "vertical",
    position: str = "bottom-right",
) -> dict[str, Any]:
    """Add a colorbar control for a continuous (single-band) raster.

    Args:
        project: The project dict (mutated in place).
        colormap: A named colormap. Ignored when ``colors`` is given.
        vmin: Value at the low end.
        vmax: Value at the high end.
        label: Title shown alongside the colorbar.
        units: Units suffix shown with the values.
        colors: Optional CSS colors defining a custom gradient.
        orientation: One of :data:`ORIENTATIONS`.
        position: One of :data:`CONTROL_POSITIONS`.

    Returns:
        The colorbar entry that was added.

    Raises:
        ValueError: If ``orientation`` or ``position`` is invalid, ``vmin`` is
            not less than ``vmax``, or ``colors`` is given but empty.
    """
    if orientation not in ORIENTATIONS:
        raise ValueError(f"orientation must be one of {sorted(ORIENTATIONS)}, got {orientation!r}")
    if position not in CONTROL_POSITIONS:
        raise ValueError(f"position must be one of {sorted(CONTROL_POSITIONS)}, got {position!r}")
    vmin_f, vmax_f = _finite(vmin, "vmin"), _finite(vmax, "vmax")
    # The app's normalizer only fixes vmin == vmax; an inverted range would
    # otherwise render a reversed gradient, so reject it here.
    if vmin_f >= vmax_f:
        raise ValueError(f"vmin ({vmin_f}) must be less than vmax ({vmax_f})")
    if colors is not None:
        if not colors:
            raise ValueError("colors must be a non-empty list when provided")
        mode = "custom"
        custom_colors = ", ".join(str(color) for color in colors)
    else:
        mode = "named"
        custom_colors = ""
    entry = _project.colorbar_gui_entry(
        mode=mode,
        colormap=colormap,
        custom_colors=custom_colors,
        vmin=vmin_f,
        vmax=vmax_f,
        label=label,
        units=units,
        orientation=orientation,
        position=position,
    )
    merge_components_state(
        project,
        "colorbar",
        lambda existing: _project.colorbar_gui_state(entry, existing=existing),
    )
    return entry


def _style_layer_ids(layer: dict[str, Any]) -> list[str]:
    """The MapLibre style layer ids a layer is drawn as, when they are derivable.

    Only layers the app draws through a single style layer with a predictable
    id qualify. `pmtiles` vector layers are deliberately absent: their ids are
    `<sourceId>-<sourceLayer>-<kind>` (``pmtilesNativeLayerIds`` in
    pmtiles-layer.ts), which the layer dict alone cannot spell out.

    Args:
        layer: A layer dict from the project's ``layers`` array.

    Returns:
        The style layer ids, or an empty list when none are derivable.
    """
    layer_id = str(layer.get("id", ""))
    layer_type = layer.get("type")
    metadata = layer.get("metadata")
    metadata = metadata if isinstance(metadata, dict) else {}
    source = layer.get("source")
    source = source if isinstance(source, dict) else {}
    # syncMbtilesLayer/syncRasterTileLayer in layer-sync.ts read both.
    is_raster = metadata.get("tileType") == "raster" or source.get("type") == "raster"

    if layer_type == "pmtiles":
        if not is_raster:
            return []
        # The archive's source id, which pmtiles_layer defaults to the layer id
        # but callers may override, and without the `layer-` prefix the other
        # raster paths carry.
        return [f"{metadata.get('sourceId') or layer_id}-raster"]
    if layer_type == "video":
        return [f"layer-{layer_id}-video"]
    if layer_type == "mbtiles":
        return [f"layer-{layer_id}-raster"] if is_raster else []
    if layer_type in RASTER_STYLE_LAYER_TYPES:
        return [f"layer-{layer_id}-raster"]
    return []


def _expand_swipe_side(project: dict[str, Any], layer_ids: list[str]) -> list[str]:
    """Add the derived style layer ids of every listed layer to one swipe side.

    The swipe control drives what each half shows by toggling MapLibre style
    layer ids. A layer drawn through a style layer of its own — a raster tile
    source as ``layer-<id>-raster``, a video as ``layer-<id>-video`` — leaves a
    side holding only the project layer id matching no style layer: the control
    treats the layer as assigned to neither side, which it renders on both
    halves. Listing both ids keeps the project layer id (what the panel
    checkboxes read) and adds the ids the control acts on.
    """
    layers = {
        layer.get("id"): layer for layer in project.get("layers", []) if isinstance(layer, dict)
    }
    expanded: list[str] = []
    for layer_id in layer_ids:
        if layer_id not in expanded:
            expanded.append(layer_id)
        layer = layers.get(layer_id)
        if not isinstance(layer, dict):
            continue
        for style_id in _style_layer_ids(layer):
            if style_id not in expanded:
                expanded.append(style_id)
    return expanded


def add_swipe(
    project: dict[str, Any],
    *,
    left_layers: list[str],
    right_layers: list[str],
    orientation: str = "vertical",
    position: float = 50,
    control_position: str = "top-right",
) -> dict[str, Any]:
    """Configure the split-map (swipe) control.

    Args:
        project: The project dict (mutated in place).
        left_layers: Layer ids shown on the left/top of the slider.
            ``"__basemap__"`` selects the basemap.
        right_layers: Layer ids shown on the right/bottom of the slider.
        orientation: One of :data:`ORIENTATIONS`.
        position: Initial slider position as a percentage, clamped to
            ``[0, 100]``.
        control_position: One of :data:`CONTROL_POSITIONS`.

    Returns:
        The swipe plugin state that was written.

    Raises:
        ValueError: If ``orientation`` or ``control_position`` is invalid.
    """
    if orientation not in ORIENTATIONS:
        raise ValueError(f"orientation must be one of {sorted(ORIENTATIONS)}, got {orientation!r}")
    if control_position not in CONTROL_POSITIONS:
        raise ValueError(
            f"control_position must be one of {sorted(CONTROL_POSITIONS)}, got {control_position!r}"
        )
    state = _project.swipe_state(
        left_layers=_expand_swipe_side(project, list(left_layers)),
        right_layers=_expand_swipe_side(project, list(right_layers)),
        orientation=orientation,
        position=min(100.0, max(0.0, float(position))),
    )
    _project.set_plugin_state(
        project,
        _project.SWIPE_PLUGIN_ID,
        state,
        position=control_position,
    )
    return state


# -- filters, labels, plugin state ---------------------------------------------


def set_layer_filter(project: dict[str, Any], ref: str, expression: Any) -> dict[str, Any]:
    """Set or clear a layer's persistent feature filter.

    The filter is the project's ``filterExpression`` -- the same one the app's
    **Select by Expression -> Filter layer** writes. It hides the features that
    do not match without changing the data, and combines with quick filters
    and the Time Slider window.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        expression: A boolean MapLibre expression (list or JSON string), e.g.
            ``[">=", ["get", "population"], 100000]``; ``None`` or ``[]``
            clears the filter.

    Returns:
        A summary of the layer, with the filter that is now set (or ``None``).

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            the expression is not a boolean expression array.
    """
    layer = find_layer(project, ref)
    if expression is None or expression == [] or expression == "":
        layer.pop("filterExpression", None)
    else:
        layer["filterExpression"] = _project.filter_expression(expression)
    return {**layer_summary(layer), "filterExpression": layer.get("filterExpression")}


def _layer_features(layer: dict[str, Any]) -> list[dict[str, Any]] | None:
    """A layer's inline features, or ``None`` when it has no local copy."""
    geojson = layer.get("geojson")
    if isinstance(geojson, dict) and isinstance(geojson.get("features"), list):
        return geojson["features"]
    return None


def set_floor_picker(
    project: dict[str, Any],
    ref: str,
    field: str | None,
    level: Any = None,
    *,
    mode: str | None = None,
) -> dict[str, Any]:
    """Link a multi-floor layer to the app's on-map floor picker, or unlink it.

    The floor picker lists the floors found in ``field`` across every linked
    layer and draws one floor (``mode="only"``) or a floor and the ones below
    it (``mode="below"``). It reads OpenStreetMap ``level`` values such as
    ``"0;1"`` and ``"-1-0"``, plain numbers, and IMDF ordinals. The choice is
    shared, so ``level`` and ``mode`` apply to every linked layer.

    The matching values are resolved from a layer's inline GeoJSON. A layer
    without inline features is linked unresolved: the app resolves it once it
    loads the layer's features (a local file re-read on open), and a layer the
    app holds no features for (vector tiles) is not narrowed.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        field: The feature property holding the floor, e.g. ``"level"``;
            ``None`` unlinks the layer.
        level: The floor to show, e.g. ``"0"`` or ``-1``. ``None`` keeps the
            floor the picker already shows (a layer linked later joins it, as
            in the app); with ``mode="all"`` it shows every floor.
        mode: ``"only"`` (the default for a level), ``"below"``, or ``"all"``.

    Returns:
        A summary of the layer with its ``levelFilter`` (or ``None``).

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            the field, level or mode is invalid.
    """
    layer = find_layer(project, ref)
    if field is None:
        layer.pop("levelFilter", None)
        return {**layer_summary(layer), "levelFilter": None}
    layers = [item for item in project.get("layers", []) if isinstance(item, dict)]
    if level is None and mode != "all":
        # Keep the shared floor, as the app's Style panel does on linking; a
        # given mode (e.g. "below", the app's "+ below") applies to it.
        # The first link with a floor decides, the target's own included, as
        # the app's currentLevelChoice does.
        for item in layers:
            link = item.get("levelFilter")
            if (
                isinstance(link, dict)
                and link.get("mode") in ("only", "below")
                and isinstance(link.get("level"), str)
            ):
                level, mode = link["level"], mode or link["mode"]
                break
    # Resolve every link first and assign them only once all succeed, so an
    # invalid field, level or mode leaves the project untouched.
    updates: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for item in layers:
        if item is layer:
            link_field: Any = field
        else:
            link = item.get("levelFilter")
            # A hand-edited link without a usable field is left alone rather
            # than blocking every floor change.
            if not isinstance(link, dict) or not isinstance(link.get("field"), str):
                continue
            if not link["field"].strip():
                continue
            link_field = link["field"]
        updates.append(
            (
                item,
                _project.level_filter(link_field, level, mode=mode, features=_layer_features(item)),
            )
        )
    for item, link in updates:
        item["levelFilter"] = link
    return {**layer_summary(layer), "levelFilter": layer.get("levelFilter")}


def set_labels(
    project: dict[str, Any],
    ref: str,
    field: str | None = None,
    *,
    expression: Any = None,
    enabled: bool | None = None,
    **options: Any,
) -> dict[str, Any]:
    """Label a vector layer's features from an attribute or an expression.

    Unspecified options keep the layer's current label settings, so a call can
    restyle labels without restating the field.

    Args:
        project: The project dict (mutated in place).
        ref: A layer id or display name.
        field: Property whose value becomes the label text.
        expression: MapLibre expression (list or JSON string) for the label
            text; overrides ``field``. ``""`` clears it.
        enabled: ``False`` hides the labels but keeps their settings, ``True``
            shows them; omitted, labels keep their current state (on for a
            layer that had none).
        **options: Label options; see :func:`geolibre.project.label_style`.

    Returns:
        The layer's labels object after the change.

    Raises:
        ValueError: If the reference does not resolve to exactly one layer, or
            an option is invalid.
    """
    layer = find_layer(project, ref)
    layer_id = str(layer.get("id", ""))
    styles = project.get("styles")
    top_level = styles.get(layer_id) if isinstance(styles, dict) else None
    style = layer.get("style")
    if not isinstance(style, dict):
        style = copy.deepcopy(_project.DEFAULT_LAYER_STYLE)
        layer["style"] = style
    current = (
        top_level.get("labels")
        if isinstance(top_level, dict) and isinstance(top_level.get("labels"), dict)
        else style.get("labels")
    )
    # A freshly created layer carries an untouched DEFAULT_LABEL_STYLE
    # (`enabled: False`, empty `field`/`expression`, default styling). Treat
    # that untouched default as "no prior labels" when enabling or supplying a
    # field/expression so `set_labels(proj, ref, "name")` enables labels
    # automatically, while preserving explicitly configured hidden labels
    # (e.g. `set_labels(proj, ref, enabled=False, size=20)`).
    if isinstance(current, dict) and current == _project.DEFAULT_LABEL_STYLE:
        if not (enabled is None and field is None and expression is None and options):
            current = None
    labels = _project.label_style(
        field,
        expression=expression,
        enabled=enabled,
        base=current if isinstance(current, dict) else None,
        **options,
    )
    style["labels"] = labels
    if isinstance(top_level, dict):
        top_level["labels"] = copy.deepcopy(labels)
    return copy.deepcopy(labels)


def set_plugin_state(
    project: dict[str, Any],
    plugin_id: str,
    state: Any = None,
    *,
    position: str | None = None,
    activate: bool = True,
    allow_unknown: bool = False,
    clear: bool = False,
) -> dict[str, Any]:
    """Store a plugin's saved state in the project, the way the app saves it.

    The blob is opaque to GeoLibre: each plugin reads its own shape in
    ``applyProjectState`` (for example the Time Slider's timeline config). The
    swipe, legend and colorbar have dedicated, validated builders --
    :func:`add_swipe`, :func:`add_legend`, :func:`add_colorbar` -- and are the
    better choice for those.

    Args:
        project: The project dict (mutated in place).
        plugin_id: A built-in plugin id from
            :data:`geolibre.project.PLUGIN_STATE_IDS`, or an external plugin's
            id with ``allow_unknown=True``.
        state: The plugin's settings blob; must be plain JSON. ``None``
            keeps the stored settings, so ``position``/``activate`` can be
            changed without resending them.
        position: Optional control corner, one of :data:`CONTROL_POSITIONS`.
        activate: Add the plugin to ``activePluginIds`` so it starts active.
        allow_unknown: Accept an id that is not a built-in plugin with saved
            state (an external plugin loaded from a manifest URL).
        clear: Remove the stored settings and nothing else (``state``,
            ``position`` and ``activate`` are then not applied, so clearing
            cannot switch the plugin on).

    Returns:
        ``{"pluginId", "active", "position", "state"}`` as now stored.

    Raises:
        ValueError: If the id is unknown (and not allowed), the position is
            invalid, the state is not plain JSON, or ``clear`` is combined
            with a ``state``.
    """
    if clear and state is not None:
        raise ValueError("pass either a state or clear=True, not both")
    if not isinstance(plugin_id, str) or not plugin_id.strip():
        raise ValueError("plugin_id must be a non-empty string")
    plugin_id = plugin_id.strip()
    if plugin_id not in _project.PLUGIN_STATE_IDS and not allow_unknown:
        raise ValueError(
            f"{plugin_id!r} is not a built-in plugin that saves project state. "
            f"Known ids: {', '.join(sorted(_project.PLUGIN_STATE_IDS))}. "
            "For an external plugin, pass allow_unknown=True."
        )
    if position is not None and position not in CONTROL_POSITIONS:
        raise ValueError(f"position must be one of {sorted(CONTROL_POSITIONS)}, got {position!r}")
    plugins = _project.ensure_plugins_block(project)
    if clear:
        # Clearing is only that: activation and the corner are left alone, so
        # wiping a plugin's settings cannot switch it on as a side effect.
        plugins["settings"].pop(plugin_id, None)
    elif state is None:
        # Reposition or (de)activate without touching the stored settings.
        if activate and plugin_id not in plugins["activePluginIds"]:
            plugins["activePluginIds"].append(plugin_id)
        elif not activate:
            plugins["activePluginIds"] = [
                pid for pid in plugins["activePluginIds"] if pid != plugin_id
            ]
        if position is not None:
            plugins["mapControlPositions"][plugin_id] = position
    else:
        _project.set_plugin_state(
            project,
            plugin_id,
            _project.json_compatible(state, "state"),
            position=position,
            activate=activate,
        )
    return {
        "pluginId": plugin_id,
        "active": plugin_id in plugins["activePluginIds"],
        "position": plugins["mapControlPositions"].get(plugin_id),
        "state": copy.deepcopy(plugins["settings"].get(plugin_id)),
    }


# -- story maps ----------------------------------------------------------------


def _story_map(project: dict[str, Any]) -> dict[str, Any]:
    """Return the project's story map, creating a default one when absent.

    Args:
        project: The project dict (mutated in place when a story is created).

    Returns:
        The live ``storymap`` dict, with every ``StoryMap`` key present.
    """
    story = project.get("storymap")
    if not isinstance(story, dict):
        story = copy.deepcopy(_project.DEFAULT_STORY_MAP)
        project["storymap"] = story
    for key, value in _project.DEFAULT_STORY_MAP.items():
        story.setdefault(key, copy.deepcopy(value))
    chapters = story["chapters"]
    story["chapters"] = (
        [chapter for chapter in chapters if isinstance(chapter, dict)]
        if isinstance(chapters, list)
        else []
    )
    return story


def _story_summary(story: dict[str, Any]) -> dict[str, Any]:
    """Summarize a story map: its settings plus one line per chapter.

    Args:
        story: A ``storymap`` dict.

    Returns:
        The settings with ``chapters`` reduced to ``{"id", "title"}`` entries.
    """
    return {
        **{key: value for key, value in story.items() if key != "chapters"},
        "chapters": [
            {"id": chapter.get("id"), "title": chapter.get("title")}
            for chapter in story["chapters"]
            if isinstance(chapter, dict)
        ],
    }


def find_story_chapter(project: dict[str, Any], ref: str | int) -> int:
    """Resolve a story chapter by id, title, or 0-based position.

    Args:
        project: The project dict.
        ref: A chapter id, a chapter title (exact, then case-insensitive), or
            an integer index.

    Returns:
        The chapter's index in ``storymap.chapters``.

    Raises:
        ValueError: If nothing matches, or a title matches several chapters.
    """
    story = project.get("storymap")
    chapters = story.get("chapters") if isinstance(story, dict) else None
    chapters = [c for c in chapters if isinstance(c, dict)] if isinstance(chapters, list) else []
    if isinstance(ref, int) and not isinstance(ref, bool):
        if -len(chapters) <= ref < len(chapters):
            return ref % len(chapters)
        raise ValueError(f"No chapter at index {ref}; the story has {len(chapters)} chapter(s)")
    for index, chapter in enumerate(chapters):
        if chapter.get("id") == ref:
            return index
    for match in (
        lambda chapter: chapter.get("title") == ref,
        lambda chapter: str(chapter.get("title", "")).casefold() == str(ref).casefold(),
    ):
        hits = [index for index, chapter in enumerate(chapters) if match(chapter)]
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            raise ValueError(f"{len(hits)} chapters are titled {ref!r}; reference one by id")
    known = ", ".join(repr(chapter.get("title")) for chapter in chapters) or "none"
    raise ValueError(f"No chapter matches {ref!r}. Chapters: {known}")


def set_story_map(project: dict[str, Any], **settings: Any) -> dict[str, Any]:
    """Set the story map's title block and presentation settings.

    Args:
        project: The project dict (mutated in place).
        **settings: Any of :data:`geolibre.project.STORY_SETTING_NAMES` --
            ``title``, ``subtitle``, ``byline``, ``footer``, ``theme``
            (``"light"``/``"dark"``), ``show_markers``, ``marker_color``,
            ``inset``, ``inset_position``, ``hide_chapter_nav``,
            ``start_slide`` and ``end_slide`` (``"none"``, ``"blank"``,
            ``"black"``, ``"global"``, ``"adjacent"``).

    Returns:
        A summary of the story map (settings plus chapter ids and titles).

    Raises:
        ValueError: If a setting is unknown or invalid.
    """
    updates = _project.story_map_settings(**settings)
    story = _story_map(project)
    story.update(updates)
    return _story_summary(story)


def _resolve_opacity_layers(project: dict[str, Any], entries: Any) -> Any:
    """Resolve the layer references in chapter opacity changes to layer ids.

    Args:
        project: The project dict.
        entries: ``None`` or a list of opacity-change mappings.

    Returns:
        The entries with ``layer`` replaced by the resolved ``layerId``.

    Raises:
        ValueError: If a layer reference does not resolve.
    """
    if not isinstance(entries, (list, tuple)):
        return entries
    resolved = []
    for entry in entries:
        if isinstance(entry, dict):
            ref = entry.get("layerId", entry.get("layer_id", entry.get("layer")))
            if isinstance(ref, str) and ref:
                entry = {
                    **{k: v for k, v in entry.items() if k not in ("layer", "layer_id")},
                    "layerId": str(find_layer(project, ref)["id"]),
                }
        resolved.append(entry)
    return resolved


def add_story_chapter(
    project: dict[str, Any],
    title: str,
    *,
    description: str = "",
    center: Iterable[float] | None = None,
    zoom: float | None = None,
    pitch: float | None = None,
    bearing: float | None = None,
    image: str | None = None,
    alignment: str = "left",
    hidden: bool = False,
    map_animation: str = "flyTo",
    rotate_animation: bool = False,
    on_enter: Any = None,
    on_exit: Any = None,
    index: int | None = None,
    chapter_id: str | None = None,
) -> dict[str, Any]:
    """Add a chapter to the project's story map (Project -> Story Map).

    A camera value left out is taken from the project's saved view, the way
    the app's **Add chapter** button captures the current map.

    Args:
        project: The project dict (mutated in place).
        title: Chapter heading.
        description: Chapter body text.
        center: Camera target ``[lng, lat]``.
        zoom: Camera zoom, 0-24.
        pitch: Camera tilt in degrees, 0-85.
        bearing: Camera rotation in degrees.
        image: Optional image URL shown in the chapter panel.
        alignment: ``"left"``, ``"center"``, ``"right"``, or ``"full"``.
        hidden: Hide the text panel while still moving the map.
        map_animation: ``"flyTo"``, ``"easeTo"``, or ``"jumpTo"``.
        rotate_animation: Slowly rotate the camera once the move settles.
        on_enter: Layer opacity changes on entering, as ``{"layer": <id or
            name>, "opacity": 0-1, "duration": ms}`` entries.
        on_exit: Layer opacity changes on leaving, in the same form.
        index: Position to insert at (clamped); appended when omitted.
        chapter_id: Explicit chapter id; a UUID by default.

    Returns:
        The chapter that was added.

    Raises:
        ValueError: If a value is invalid, a layer reference does not resolve,
            or ``chapter_id`` is already used.
    """
    view = project.get("mapView") if isinstance(project.get("mapView"), dict) else {}
    view_center = view.get("center") or [0, 0]
    chapter = _project.story_chapter(
        title,
        center=list(center) if center is not None else list(view_center),
        zoom=zoom if zoom is not None else view.get("zoom", 2),
        pitch=pitch if pitch is not None else view.get("pitch", 0),
        bearing=bearing if bearing is not None else view.get("bearing", 0),
        description=description,
        image=image,
        alignment=alignment,
        hidden=hidden,
        map_animation=map_animation,
        rotate_animation=rotate_animation,
        on_enter=_resolve_opacity_layers(project, on_enter),
        on_exit=_resolve_opacity_layers(project, on_exit),
        chapter_id=chapter_id,
    )
    story = _story_map(project)
    chapters = story["chapters"]
    if any(isinstance(c, dict) and c.get("id") == chapter["id"] for c in chapters):
        raise ValueError(f"a chapter with id {chapter['id']!r} already exists")
    position = len(chapters) if index is None else max(0, min(len(chapters), int(index)))
    chapters.insert(position, chapter)
    return copy.deepcopy(chapter)


def remove_story_chapter(project: dict[str, Any], ref: str | int) -> dict[str, Any]:
    """Remove a story chapter by id, title, or index.

    Args:
        project: The project dict (mutated in place).
        ref: A chapter id, title, or 0-based index.

    Returns:
        A summary of the story map after the removal.

    Raises:
        ValueError: If the reference does not resolve to exactly one chapter.
    """
    story = _story_map(project)
    story["chapters"].pop(find_story_chapter(project, ref))
    return _story_summary(story)


def move_story_chapter(project: dict[str, Any], ref: str | int, index: int) -> dict[str, Any]:
    """Move a story chapter to a new position.

    Args:
        project: The project dict (mutated in place).
        ref: A chapter id, title, or 0-based index.
        index: The destination position (clamped to the chapter list).

    Returns:
        A summary of the story map after the move.

    Raises:
        ValueError: If the reference does not resolve to exactly one chapter.
    """
    story = _story_map(project)
    chapter = story["chapters"].pop(find_story_chapter(project, ref))
    destination = max(0, min(len(story["chapters"]), int(index)))
    story["chapters"].insert(destination, chapter)
    return _story_summary(story)


# -- bookmarks ------------------------------------------------------------------


def _bookmark_lists(project: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return the project's bookmark and folder lists, creating them if absent.

    Args:
        project: The project dict (mutated in place when a list is created).

    Returns:
        The live ``bookmarks`` and ``bookmarkGroups`` lists.
    """
    lists = []
    for key in ("bookmarks", "bookmarkGroups"):
        value = project.get(key)
        if not isinstance(value, list):
            value = []
            project[key] = value
        lists.append(value)
    return lists[0], lists[1]


def _drop_empty_bookmark_lists(project: dict[str, Any]) -> None:
    """Remove empty bookmark lists, as the app omits them when saving."""
    for key in ("bookmarks", "bookmarkGroups"):
        if project.get(key) == []:
            del project[key]


def bookmark_summary(project: dict[str, Any]) -> list[dict[str, Any]]:
    """List the project's bookmarks with the name of the folder each is in.

    Args:
        project: The project dict.

    Returns:
        ``{"id", "name", "folder"}`` entries in panel order.
    """
    folders = {
        folder.get("id"): folder.get("name")
        for folder in project.get("bookmarkGroups") or []
        if isinstance(folder, dict)
    }
    return [
        {
            "id": entry.get("id"),
            "name": entry.get("name"),
            "folder": folders.get(entry.get("groupId")),
        }
        for entry in project.get("bookmarks") or []
        if isinstance(entry, dict)
    ]


def find_bookmark(project: dict[str, Any], ref: str | int) -> int:
    """Resolve a bookmark by id, name, or 0-based position.

    Args:
        project: The project dict.
        ref: A bookmark id, a bookmark name (exact, then case-insensitive), or
            an integer index.

    Returns:
        The bookmark's index in ``bookmarks``.

    Raises:
        ValueError: If nothing matches, or a name matches several bookmarks.
    """
    entries = [entry for entry in project.get("bookmarks") or [] if isinstance(entry, dict)]
    if isinstance(ref, int) and not isinstance(ref, bool):
        if 0 <= ref < len(entries):
            return ref
        raise ValueError(f"bookmark index {ref} is out of range (0-{len(entries) - 1})")
    text = str(ref)
    for index, entry in enumerate(entries):
        if entry.get("id") == text:
            return index
    for matcher in (lambda name: name == text, lambda name: name.lower() == text.lower()):
        matches = [i for i, entry in enumerate(entries) if matcher(str(entry.get("name", "")))]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise ValueError(f"several bookmarks are named {text!r}; use the id")
    raise ValueError(f"no bookmark matches {text!r}")


def add_bookmark(
    project: dict[str, Any],
    name: str,
    *,
    center: Iterable[float] | None = None,
    zoom: float | None = None,
    pitch: float | None = None,
    bearing: float | None = None,
    folder: str | None = None,
    visible_layers: Iterable[str] | None = None,
    bookmark_id: str | None = None,
    created_at: int | None = None,
) -> dict[str, Any]:
    """Add a saved map view to the project's Bookmarks panel.

    A camera value left out is taken from the project's saved view, the way
    the panel's **Add** button captures the current map.

    Args:
        project: The project dict (mutated in place).
        name: Bookmark name.
        center: Camera target ``[lng, lat]``.
        zoom: Camera zoom, 0-24.
        pitch: Camera tilt in degrees, 0-85.
        bearing: Camera rotation in degrees.
        folder: A folder id or name to file it under; a new name creates the
            folder. Ungrouped when omitted.
        visible_layers: Layers (ids or names) to show when the bookmark is
            opened; the others are hidden. Omit to leave visibility alone.
        bookmark_id: Explicit bookmark id; a UUID by default.
        created_at: Creation time in milliseconds since the epoch; now by
            default.

    Returns:
        The bookmark that was added.

    Raises:
        ValueError: If a value is invalid, a layer does not resolve,
            ``bookmark_id`` is already used, or the project already holds
            :data:`geolibre.project.MAX_BOOKMARKS` bookmarks.
    """
    existing = [b for b in project.get("bookmarks") or [] if isinstance(b, dict)]
    if len(existing) >= _project.MAX_BOOKMARKS:
        raise ValueError(
            f"the project already has {len(existing)} bookmarks, the most the app keeps "
            f"({_project.MAX_BOOKMARKS}); remove one first"
        )
    view = project.get("mapView") if isinstance(project.get("mapView"), dict) else {}
    existing_folders = [f for f in project.get("bookmarkGroups") or [] if isinstance(f, dict)]
    new_folder: dict[str, Any] | None = None
    group_id: str | None = None
    if folder is not None:
        match = next((f for f in existing_folders if folder in (f.get("id"), f.get("name"))), None)
        if match is None:
            new_folder = match = _project.bookmark_folder(str(folder))
        group_id = str(match["id"])
    # Validate everything before touching the project, so a refused bookmark
    # leaves it unchanged.
    entry = _project.bookmark(
        name,
        center=list(center) if center is not None else list(view.get("center") or [0, 0]),
        zoom=zoom if zoom is not None else view.get("zoom", 2),
        pitch=pitch if pitch is not None else view.get("pitch", 0),
        bearing=bearing if bearing is not None else view.get("bearing", 0),
        group_id=group_id,
        visible_layer_ids=(
            resolve_layer_ids(project, visible_layers) if visible_layers is not None else None
        ),
        bookmark_id=bookmark_id,
        created_at=created_at,
    )
    if any(
        isinstance(b, dict) and b.get("id") == entry["id"] for b in project.get("bookmarks") or []
    ):
        raise ValueError(f"a bookmark with id {entry['id']!r} already exists")
    bookmarks, folders = _bookmark_lists(project)
    if new_folder is not None:
        folders.append(new_folder)
    # The panel keeps a folder's bookmarks together: file a new member right
    # after the folder's last one.
    position = len(bookmarks)
    if group_id is not None:
        members = [
            i
            for i, b in enumerate(bookmarks)
            if isinstance(b, dict) and b.get("groupId") == group_id
        ]
        if members:
            position = members[-1] + 1
    bookmarks.insert(position, entry)
    _drop_empty_bookmark_lists(project)
    return copy.deepcopy(entry)


def remove_bookmark(project: dict[str, Any], ref: str | int) -> list[dict[str, Any]]:
    """Remove a bookmark by id, name, or index.

    Args:
        project: The project dict (mutated in place).
        ref: A bookmark id, name, or 0-based index.

    Returns:
        The remaining bookmarks, as :func:`bookmark_summary` lists them.

    Raises:
        ValueError: If the reference does not resolve to exactly one bookmark.
    """
    index = find_bookmark(project, ref)
    bookmarks, _ = _bookmark_lists(project)
    entries = [i for i, entry in enumerate(bookmarks) if isinstance(entry, dict)]
    bookmarks.pop(entries[index])
    _drop_empty_bookmark_lists(project)
    return bookmark_summary(project)


# -- layer groups --------------------------------------------------------------


def _layer_groups(project: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the project's ``layerGroups`` list, creating it when absent."""
    groups = project.get("layerGroups")
    if not isinstance(groups, list):
        groups = []
        project["layerGroups"] = groups
    return groups


def _drop_empty_layer_groups(project: dict[str, Any]) -> None:
    """Remove an empty ``layerGroups`` list, as the app omits it when saving."""
    if project.get("layerGroups") == []:
        del project["layerGroups"]


def layer_group_summary(project: dict[str, Any]) -> list[dict[str, Any]]:
    """List the project's layer groups with their member layer ids.

    Args:
        project: The project dict.

    Returns:
        ``{"id", "name", "parentId", "visible", "opacity", "layerIds"}`` entries
        in panel order.
    """
    members: dict[str, list[str]] = {}
    for layer in layers_of(project):
        if isinstance(layer, dict) and isinstance(layer.get("groupId"), str):
            members.setdefault(layer["groupId"], []).append(str(layer.get("id")))
    return [
        {
            "id": group.get("id"),
            "name": group.get("name"),
            "parentId": group.get("parentId"),
            "visible": group.get("visible", True),
            "opacity": group.get("opacity", 1),
            "layerIds": members.get(str(group.get("id")), []),
        }
        for group in project.get("layerGroups") or []
        if isinstance(group, dict)
    ]


def find_layer_group(project: dict[str, Any], ref: str) -> dict[str, Any]:
    """Resolve a layer group by id or name.

    Args:
        project: The project dict.
        ref: A group id, or a group name (exact, then case-insensitive).

    Returns:
        The matching group dict (the live object).

    Raises:
        ValueError: If nothing matches, or a name matches several groups.
    """
    groups = [group for group in project.get("layerGroups") or [] if isinstance(group, dict)]
    text = str(ref)
    for group in groups:
        if group.get("id") == text:
            return group
    for matcher in (lambda name: name == text, lambda name: name.casefold() == text.casefold()):
        matches = [group for group in groups if matcher(str(group.get("name", "")))]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise ValueError(f"several layer groups are named {text!r}; use the id")
    raise ValueError(f"no layer group matches {text!r}")


def _keep_group_contiguous(project: dict[str, Any], group_id: str) -> None:
    """Move a group's member layers next to each other, at the first member.

    The app does the same on load (``normalizeGroupContiguity``); doing it here
    keeps the saved draw order the one the user will see.
    """
    layers = layers_of(project)
    members = [
        layer for layer in layers if isinstance(layer, dict) and layer.get("groupId") == group_id
    ]
    if len(members) < 2:
        return
    member_ids = {id(layer) for layer in members}
    first = next(i for i, layer in enumerate(layers) if id(layer) in member_ids)
    others = [layer for layer in layers if id(layer) not in member_ids]
    # Every layer before the first member is a non-member, so the members go
    # back in right after those.
    layers[:] = others[:first] + members + others[first:]


def set_layer_group(
    project: dict[str, Any], layers: Iterable[str], group: str | None
) -> list[dict[str, Any]]:
    """Move layers into a group, or out of every group.

    Args:
        project: The project dict (mutated in place).
        layers: Layer ids or names.
        group: A group id or name, or None to ungroup the layers.

    Returns:
        The project's groups, as :func:`layer_group_summary` lists them.

    Raises:
        ValueError: If a layer or the group does not resolve.
    """
    targets = [find_layer(project, str(ref)) for ref in layers]
    group_id = str(find_layer_group(project, group)["id"]) if group is not None else None
    for layer in targets:
        if group_id is None:
            layer.pop("groupId", None)
        else:
            layer["groupId"] = group_id
    # Normalize all groups in first-member order, as the app does on load.
    group_ids = dict.fromkeys(
        layer["groupId"]
        for layer in layers_of(project)
        if isinstance(layer, dict) and layer.get("groupId")
    )
    for affected_group in group_ids:
        _keep_group_contiguous(project, affected_group)
    return layer_group_summary(project)


def add_layer_group(
    project: dict[str, Any],
    name: str,
    *,
    parent: str | None = None,
    layers: Iterable[str] | None = None,
    collapsed: bool = False,
    visible: bool = True,
    opacity: float = 1.0,
    group_id: str | None = None,
) -> dict[str, Any]:
    """Add a group (folder) to the Layers panel.

    Args:
        project: The project dict (mutated in place).
        name: Group name.
        parent: A group id or name to nest this group in.
        layers: Layer ids or names to move into the new group.
        collapsed: Start collapsed in the panel.
        visible: Group visibility, ANDed with each member's own.
        opacity: Group opacity in [0, 1], multiplied into each member's.
        group_id: Explicit group id; a UUID by default.

    Returns:
        The new group, with its member ``layerIds``.

    Raises:
        ValueError: If a value is invalid, the id is taken, or a reference does
            not resolve.
    """
    parent_id = str(find_layer_group(project, parent)["id"]) if parent is not None else None
    group = _project.layer_group(
        name,
        parent_id=parent_id,
        collapsed=collapsed,
        visible=visible,
        opacity=opacity,
        group_id=group_id,
    )
    if any(
        isinstance(existing, dict) and existing.get("id") == group["id"]
        for existing in project.get("layerGroups") or []
    ):
        raise ValueError(f"a layer group with id {group['id']!r} already exists")
    # Resolve the layers before adding the group so a bad reference leaves the
    # project unchanged.
    targets = [str(find_layer(project, str(ref))["id"]) for ref in layers or []]
    _layer_groups(project).append(group)
    if targets:
        set_layer_group(project, targets, group["id"])
    return next(entry for entry in layer_group_summary(project) if entry["id"] == group["id"])


def remove_layer_group(project: dict[str, Any], ref: str) -> list[dict[str, Any]]:
    """Remove a layer group, keeping its layers and subgroups.

    Member layers and child groups move up to the removed group's parent (the
    panel root when it had none), as the Layers panel's ungroup does.

    Args:
        project: The project dict (mutated in place).
        ref: A group id or name.

    Returns:
        The remaining groups, as :func:`layer_group_summary` lists them.

    Raises:
        ValueError: If the reference does not resolve to exactly one group.
    """
    group = find_layer_group(project, ref)
    group_id = str(group["id"])
    parent_id = group.get("parentId")
    for layer in layers_of(project):
        if isinstance(layer, dict) and layer.get("groupId") == group_id:
            if parent_id:
                layer["groupId"] = parent_id
            else:
                layer.pop("groupId", None)
    groups = _layer_groups(project)
    for other in groups:
        if isinstance(other, dict) and other.get("parentId") == group_id:
            if parent_id:
                other["parentId"] = parent_id
            else:
                other.pop("parentId", None)
    groups[:] = [entry for entry in groups if entry is not group]
    if parent_id:
        _keep_group_contiguous(project, str(parent_id))
    _drop_empty_layer_groups(project)
    return layer_group_summary(project)


# -- dashboards ----------------------------------------------------------------


def dashboard_summary(project: dict[str, Any]) -> dict[str, Any]:
    """Describe the project's Dashboard panel.

    Args:
        project: The project dict.

    Returns:
        ``{"columns", "widgets"}``, the widgets as stored.
    """
    columns = project.get("dashboardColumns")
    return {
        "columns": columns
        if isinstance(columns, int) and not isinstance(columns, bool)
        else _project.DEFAULT_DASHBOARD_COLUMNS,
        "widgets": copy.deepcopy(
            [widget for widget in project.get("widgets") or [] if isinstance(widget, dict)]
        ),
    }


def add_dashboard_widget(
    project: dict[str, Any],
    layer: str,
    widget_type: str,
    *,
    widget_id: str | None = None,
    **options: Any,
) -> dict[str, Any]:
    """Add a chart, indicator, selector, or list widget to the Dashboard panel.

    Args:
        project: The project dict (mutated in place).
        layer: Id or name of the layer the widget reads.
        widget_type: One of :data:`geolibre.project.DASHBOARD_WIDGET_TYPES`.
        widget_id: Explicit widget id; a UUID by default.
        **options: Widget options; see :func:`geolibre.project.dashboard_widget`.

    Returns:
        The widget that was added.

    Raises:
        ValueError: If the layer does not resolve, an option is invalid, or the
            id is taken.
    """
    layer_id = str(find_layer(project, layer)["id"])
    widget = _project.dashboard_widget(layer_id, widget_type, widget_id=widget_id, **options)
    widgets = project.get("widgets")
    if not isinstance(widgets, list):
        widgets = []
        project["widgets"] = widgets
    if any(isinstance(entry, dict) and entry.get("id") == widget["id"] for entry in widgets):
        raise ValueError(f"a dashboard widget with id {widget['id']!r} already exists")
    widgets.append(widget)
    return copy.deepcopy(widget)


def remove_dashboard_widget(project: dict[str, Any], ref: str | int) -> dict[str, Any]:
    """Remove a dashboard widget by id, title, or 0-based position.

    Args:
        project: The project dict (mutated in place).
        ref: A widget id, a widget title, or an index.

    Returns:
        The dashboard after the removal, as :func:`dashboard_summary` gives it.

    Raises:
        ValueError: If the reference does not resolve to exactly one widget.
    """
    widgets = [widget for widget in project.get("widgets") or [] if isinstance(widget, dict)]
    if isinstance(ref, int) and not isinstance(ref, bool):
        if not 0 <= ref < len(widgets):
            raise ValueError(f"widget index {ref} is out of range")
        target = widgets[ref]
    else:
        text = str(ref)
        matches = [widget for widget in widgets if widget.get("id") == text] or [
            widget for widget in widgets if widget.get("title") == text
        ]
        if not matches:
            raise ValueError(f"no dashboard widget matches {text!r}")
        if len(matches) > 1:
            raise ValueError(f"several dashboard widgets are titled {text!r}; use the id")
        target = matches[0]
    project["widgets"] = [widget for widget in project.get("widgets") or [] if widget is not target]
    if not project["widgets"]:
        del project["widgets"]
    return dashboard_summary(project)


def set_dashboard_columns(project: dict[str, Any], columns: int) -> dict[str, Any]:
    """Set how many columns the Dashboard panel lays its widgets out in.

    Args:
        project: The project dict (mutated in place).
        columns: An integer from 1 to 6.

    Returns:
        The dashboard, as :func:`dashboard_summary` gives it.

    Raises:
        ValueError: If ``columns`` is out of range.
    """
    low, high = _project.MIN_DASHBOARD_COLUMNS, _project.MAX_DASHBOARD_COLUMNS
    if isinstance(columns, bool) or not isinstance(columns, int) or not low <= columns <= high:
        raise ValueError(f"columns must be an integer from {low} to {high}, got {columns!r}")
    project["dashboardColumns"] = columns
    return dashboard_summary(project)


# -- print layout --------------------------------------------------------------


def set_print_layout(
    project: dict[str, Any], *, reset: bool = False, **settings: Any
) -> dict[str, Any]:
    """Change the project's Print Layout composer settings.

    Only the settings passed are changed; the app fills every other one from
    its defaults when the project opens. ``element_offsets`` merges by element
    name; each supplied element replaces that element's offset record. Use
    ``reset=True`` to discard all previously stored settings.
    Layer settings (``table_layer_id``,
    ``chart_layer_id``, ``atlas_layer_id``) take a layer id or name.

    Args:
        project: The project dict (mutated in place).
        reset: Start from the defaults instead of the stored settings.
        **settings: Settings in ``snake_case`` or ``camelCase``; see
            :func:`geolibre.project.print_layout_settings`.

    Returns:
        The stored ``printLayout`` settings (only those that differ from the
        app's defaults are listed by the app, but every stored key is kept).

    Raises:
        ValueError: If a setting is unknown, its value is invalid, or a layer
            does not resolve.
    """
    validated = _project.print_layout_settings(**settings)
    for key in _project.PRINT_LAYOUT_LAYER_FIELDS:
        value = validated.get(key)
        if isinstance(value, str) and value:
            validated[key] = str(find_layer(project, value)["id"])
    current = project.get("printLayout")
    stored = {} if reset or not isinstance(current, dict) else current
    if "elementOffsets" in validated and not reset:
        offsets = stored.get("elementOffsets")
        validated["elementOffsets"] = {
            **(offsets if isinstance(offsets, dict) else {}),
            **validated["elementOffsets"],
        }
    stored.update(validated)
    interval = stored.get("gridInterval", 0)
    if (
        stored.get("gridType") == "mgrs"
        and not isinstance(interval, bool)
        and isinstance(interval, (int, float))
        and 0 < interval <= 10000000
    ):
        stored["gridInterval"] = math.ceil(interval / 1000) * 1000
    if stored:
        project["printLayout"] = stored
    else:
        project.pop("printLayout", None)
    return copy.deepcopy(stored)


def _drop_dashboard_and_print_references(project: dict[str, Any], layer_id: str) -> None:
    """Drop dashboard widgets and Print Layout blocks bound to a removed layer.

    Mirrors ``applyProjectToStore`` (widgets) and
    ``scrubPrintLayoutForRemovedLayers`` (print blocks).
    """
    widgets = project.get("widgets")
    if isinstance(widgets, list):
        kept = [
            widget
            for widget in widgets
            if not (isinstance(widget, dict) and widget.get("layerId") == layer_id)
        ]
        if kept:
            project["widgets"] = kept
        else:
            del project["widgets"]
    layout = project.get("printLayout")
    if isinstance(layout, dict):
        for key, flag in (
            ("tableLayerId", "showDataTable"),
            ("chartLayerId", "showDataChart"),
            ("atlasLayerId", "atlasEnabled"),
        ):
            if layout.get(key) == layer_id:
                layout[key] = ""
                layout[flag] = False


# -- streaming layers ---------------------------------------------------------


def add_streaming_layer(
    project: dict[str, Any],
    name: str,
    protocol: str,
    url: str,
    *,
    topic: str | None = None,
    entity_id_field: str | None = None,
    timestamp_field: str | None = None,
    trail_max_points: int | None = None,
    max_entities: int | None = None,
    temporal_window_ms: float | None = None,
    poll_interval_ms: float | None = None,
    geofences: list[dict[str, Any]] | None = None,
    data: Any = None,
    style: dict[str, Any] | None = None,
    index: int | None = None,
) -> str:
    """Build and add a real-time ``"streaming"`` layer to ``project``.

    Args:
        project: The project dict (mutated in place).
        name: Layer display name.
        protocol: One of ``"websocket"``, ``"sse"``, ``"mqtt"``, ``"sensorthings"``.
        url: Endpoint URL whose scheme matches ``protocol``.
        topic: Optional MQTT topic or SensorThings relative path/query.
        entity_id_field: Optional entity identifier property name.
        timestamp_field: Optional observation timestamp property name.
        trail_max_points: Optional max trail positions retained per entity.
        max_entities: Optional max distinct entities tracked simultaneously.
        temporal_window_ms: Optional sliding temporal window in milliseconds.
        poll_interval_ms: Optional SensorThings HTTP polling interval in ms.
        geofences: Optional list of polygon/circle geofence dicts.
        data: Optional initial GeoJSON snapshot.
        style: Optional style overrides merged into the default layer style.
        index: Optional draw-order position.

    Returns:
        The id of the added streaming layer.
    """
    layer = _project.streaming_layer(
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
        data=data,
        **(style or {}),
    )
    return add_layer(project, layer, index=index)


# -- Model Builder ------------------------------------------------------------


def _resolve_model_graph_layer_refs(project: dict[str, Any], graph: dict[str, Any]) -> None:
    """Resolve input node ``layerId`` names to layer ids when they match uniquely."""
    layers = [layer for layer in layers_of(project) if isinstance(layer, dict)]
    known_ids = {str(layer["id"]) for layer in layers if isinstance(layer.get("id"), str)}
    by_name: dict[str, list[str]] = {}
    for layer in layers:
        lid = layer.get("id")
        lname = layer.get("name")
        if isinstance(lid, str) and isinstance(lname, str):
            by_name.setdefault(lname, []).append(lid)

    def _walk(subgraph: dict[str, Any]) -> None:
        for node in subgraph.get("nodes") or ():
            if not isinstance(node, dict):
                continue
            ref = node.get("layerId")
            if isinstance(ref, str) and ref not in known_ids:
                matches = by_name.get(ref)
                if matches and len(matches) == 1:
                    node["layerId"] = matches[0]
            body = node.get("body")
            if isinstance(body, dict):
                _walk(body)

    _walk(graph)


def model_summary(project: dict[str, Any]) -> list[dict[str, Any]]:
    """Return a detached, credential-redacted list of saved Model Builder models."""
    return [
        _project.redact_model(model)
        for model in project.get("models") or []
        if isinstance(model, dict)
    ]


def add_model(
    project: dict[str, Any],
    name: str,
    *,
    steps: list[dict[str, Any]] | None = None,
    graph: dict[str, Any] | None = None,
    model_id: str | None = None,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Add (or replace, with ``overwrite=True``) a saved Model Builder model.

    Args:
        project: The project dict (mutated in place).
        name: Human-readable model name.
        steps: Optional linear chain of processing steps.
        graph: Optional Model Builder node-and-edge graph.
        model_id: Optional explicit model id; a UUID by default.
        overwrite: Replace an existing model with the same id.

    Returns:
        The model dict that was stored.

    Raises:
        ValueError: If the model is invalid or its id already exists when
            ``overwrite`` is False.
    """
    model = _project.processing_model(name, steps=steps, graph=graph, model_id=model_id)
    if isinstance(model.get("graph"), dict):
        _resolve_model_graph_layer_refs(project, model["graph"])

    models = project.get("models")
    if not isinstance(models, list):
        models = []
        project["models"] = models

    existing_idx = next(
        (
            idx
            for idx, entry in enumerate(models)
            if isinstance(entry, dict) and entry.get("id") == model["id"]
        ),
        None,
    )
    if existing_idx is not None:
        if not overwrite:
            raise ValueError(
                f"a processing model with id {model['id']!r} already exists; "
                "pass overwrite=True to replace it"
            )
        models[existing_idx] = model
    else:
        models.append(model)
    return copy.deepcopy(model)


def remove_model(project: dict[str, Any], ref: str | int) -> list[dict[str, Any]]:
    """Remove a saved processing model by id, name, or 0-based index.

    Args:
        project: The project dict (mutated in place).
        ref: A model id, model name, or 0-based index.

    Returns:
        The remaining models, as :func:`model_summary` returns them.

    Raises:
        ValueError: If the reference does not resolve to exactly one model.
    """
    models = [model for model in project.get("models") or [] if isinstance(model, dict)]
    if isinstance(ref, int) and not isinstance(ref, bool):
        if not 0 <= ref < len(models):
            raise ValueError(f"model index {ref} is out of range")
        target = models[ref]
    else:
        text = str(ref)
        matches = [m for m in models if m.get("id") == text] or [
            m for m in models if m.get("name") == text
        ]
        if not matches:
            raise ValueError(f"no processing model matches {text!r}")
        if len(matches) > 1:
            raise ValueError(f"several processing models are named {text!r}; use the id")
        target = matches[0]
    remaining = [entry for entry in project.get("models") or [] if entry is not target]
    if remaining:
        project["models"] = remaining
    else:
        project.pop("models", None)
    return model_summary(project)


# -- appParameters ------------------------------------------------------------


def app_parameter_summary(project: dict[str, Any]) -> list[dict[str, Any]]:
    """Return a detached, credential-redacted list of ``appParameters`` controls."""
    return [
        _project.redact_app_parameter(param)
        for param in project.get("appParameters") or []
        if isinstance(param, dict)
    ]


def add_app_parameter(
    project: dict[str, Any],
    param_id: str,
    param_type: str,
    *,
    label: str | None = None,
    description: str | None = None,
    value: Any = _project._MODEL_UNSET,
    default_value: Any = _project._MODEL_UNSET,
    min_value: float | None = None,
    max_value: float | None = None,
    step: float | None = None,
    unit: str | None = None,
    options: list[Any] | None = None,
    min_date: str | None = None,
    max_date: str | None = None,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Add (or replace, with ``overwrite=True``) a reactive ``appParameters`` control.

    Args:
        project: The project dict (mutated in place).
        param_id: Stable parameter id (referenced via ``{{id}}`` or bindings).
        param_type: One of ``"number"``, ``"select"``, ``"boolean"``,
            ``"date-range"``, ``"aoi"``.
        label: Optional human-readable control label.
        description: Optional helper caption.
        value: Active parameter value.
        default_value: Default/reset value.
        min_value: Minimum bound for ``"number"`` parameters.
        max_value: Maximum bound for ``"number"`` parameters.
        step: Positive increment for ``"number"`` parameters.
        unit: Unit suffix for ``"number"`` parameters.
        options: Option list for ``"select"`` parameters.
        min_date: Earliest ISO date for ``"date-range"`` parameters.
        max_date: Latest ISO date for ``"date-range"`` parameters.
        overwrite: Replace an existing parameter with the same id.

    Returns:
        The stored ``AppParameter`` dict.
    """
    param = _project.app_parameter(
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
    )
    params = project.get("appParameters")
    if not isinstance(params, list):
        params = []
        project["appParameters"] = params

    existing_idx = next(
        (
            idx
            for idx, entry in enumerate(params)
            if isinstance(entry, dict) and entry.get("id") == param["id"]
        ),
        None,
    )
    if existing_idx is not None:
        if not overwrite:
            raise ValueError(
                f"an app parameter with id {param['id']!r} already exists; "
                "pass overwrite=True to replace it"
            )
        params[existing_idx] = param
    else:
        params.append(param)
    return copy.deepcopy(param)


def set_app_parameters(
    project: dict[str, Any], parameters: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Replace the project's ``appParameters`` list with validated controls.

    Passing an empty list clears ``appParameters`` from the project.
    """
    if not isinstance(parameters, (list, tuple)):
        raise ValueError("parameters must be a list of app parameter objects")
    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for spec in parameters:
        param = _project.coerce_app_parameter(spec)
        if param["id"] in seen_ids:
            raise ValueError(f"duplicate app parameter id: {param['id']!r}")
        seen_ids.add(param["id"])
        normalized.append(param)
    if normalized:
        project["appParameters"] = normalized
    else:
        project.pop("appParameters", None)
    return app_parameter_summary(project)


def remove_app_parameter(project: dict[str, Any], param_id: str) -> list[dict[str, Any]]:
    """Remove an ``appParameters`` control by id.

    Raises:
        ValueError: If no parameter with ``param_id`` exists.
    """
    if not isinstance(param_id, str) or not param_id.strip():
        raise ValueError("param_id must be a non-empty string")
    params = [p for p in project.get("appParameters") or [] if isinstance(p, dict)]
    if not any(p.get("id") == param_id for p in params):
        raise ValueError(f"no app parameter with id {param_id!r}")
    remaining = [
        entry
        for entry in project.get("appParameters") or []
        if not (isinstance(entry, dict) and entry.get("id") == param_id)
    ]
    if remaining:
        project["appParameters"] = remaining
    else:
        project.pop("appParameters", None)
    return app_parameter_summary(project)


# -- quickFilters & layer.derivation ------------------------------------------

_VECTOR_TOOL_LAYER_PARAM_KEYS = _project.VECTOR_TOOL_LAYER_PARAM_KEYS


def _resolve_optional_layer_id(project: dict[str, Any], ref: str) -> str:
    """Resolve *ref* by exact layer id first, then unique layer name, else preserve *ref*."""
    layers = [layer for layer in layers_of(project) if isinstance(layer, dict)]
    for layer in layers:
        if layer.get("id") == ref:
            return ref
    by_name = [layer for layer in layers if layer.get("name") == ref]
    if len(by_name) == 1 and isinstance(by_name[0].get("id"), str):
        return by_name[0]["id"]
    if len(by_name) > 1:
        raise ValueError(f"several layers are named {ref!r}; pass the layer id instead")
    return ref


def _resolve_optional_model_id(project: dict[str, Any], ref: str) -> str:
    """Resolve *ref* by exact model id first, then unique model name, else preserve *ref*."""
    models: list[dict[str, Any]] = []
    for key in ("models", "processingModels"):
        raw = project.get(key)
        if isinstance(raw, list):
            models.extend(m for m in raw if isinstance(m, dict))
    for model in models:
        if model.get("id") == ref:
            return ref
    by_name = [m for m in models if m.get("name") == ref]
    if len(by_name) == 1 and isinstance(by_name[0].get("id"), str):
        return by_name[0]["id"]
    if len(by_name) > 1:
        raise ValueError(f"several models are named {ref!r}; pass the model id instead")
    return ref


def quick_filter_summary(project: dict[str, Any], ref: str) -> list[dict[str, Any]]:
    """Return a detached list of ``quickFilters`` configured on one layer."""
    layer = find_layer(project, ref)
    return [
        copy.deepcopy(entry) for entry in layer.get("quickFilters") or [] if isinstance(entry, dict)
    ]


def add_quick_filter(
    project: dict[str, Any],
    ref: str,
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
    overwrite: bool = False,
) -> dict[str, Any]:
    """Add (or replace, with ``overwrite=True``) a ``quickFilters`` control on a layer."""
    layer = find_layer(project, ref)
    qf = _project.quick_filter(
        field,
        kind,
        filter_id=filter_id,
        enabled=enabled,
        values=values,
        include_blank=include_blank,
        min_value=min_value,
        max_value=max_value,
        start=start,
        end=end,
        date_kind=date_kind,
        operator=operator,
        text=text,
    )
    filters = layer.get("quickFilters")
    if not isinstance(filters, list):
        filters = []
        layer["quickFilters"] = filters

    existing_idx = next(
        (
            idx
            for idx, entry in enumerate(filters)
            if isinstance(entry, dict) and entry.get("id") == qf["id"]
        ),
        None,
    )
    if existing_idx is not None:
        if not overwrite:
            raise ValueError(
                f"a quick filter with id {qf['id']!r} already exists on layer "
                f"{layer.get('name', ref)!r}; pass overwrite=True to replace it"
            )
        filters[existing_idx] = qf
    else:
        filters.append(qf)
    return copy.deepcopy(qf)


def set_quick_filters(
    project: dict[str, Any], ref: str, filters: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Replace a layer's ``quickFilters`` list with validated controls.

    Passing an empty list clears ``quickFilters`` from the layer.
    """
    layer = find_layer(project, ref)
    if not isinstance(filters, (list, tuple)):
        raise ValueError("filters must be a list of quick filter objects")
    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for spec in filters:
        qf = _project.coerce_quick_filter(spec)
        if qf["id"] in seen_ids:
            raise ValueError(f"duplicate quick filter id: {qf['id']!r}")
        seen_ids.add(qf["id"])
        normalized.append(qf)
    if normalized:
        layer["quickFilters"] = normalized
    else:
        layer.pop("quickFilters", None)
    return quick_filter_summary(project, str(layer["id"]))


def remove_quick_filter(
    project: dict[str, Any], ref: str, filter_ref: str | int
) -> list[dict[str, Any]]:
    """Remove a layer's quick filter by id, unique field name, or 0-based index."""
    layer = find_layer(project, ref)
    filters = [entry for entry in layer.get("quickFilters") or [] if isinstance(entry, dict)]
    if isinstance(filter_ref, int) and not isinstance(filter_ref, bool):
        if not 0 <= filter_ref < len(filters):
            raise ValueError(f"quick filter index {filter_ref} is out of range")
        target = filters[filter_ref]
    else:
        text = str(filter_ref)
        matches = [entry for entry in filters if entry.get("id") == text] or [
            entry for entry in filters if entry.get("field") == text
        ]
        if not matches:
            raise ValueError(f"no quick filter matches {text!r}")
        if len(matches) > 1:
            raise ValueError(f"several quick filters target field {text!r}; use the id")
        target = matches[0]
    remaining = [entry for entry in layer.get("quickFilters") or [] if entry is not target]
    if remaining:
        layer["quickFilters"] = remaining
    else:
        layer.pop("quickFilters", None)
    return quick_filter_summary(project, str(layer["id"]))


def set_layer_derivation(
    project: dict[str, Any],
    ref: str,
    kind: str | None = None,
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
) -> dict[str, Any] | None:
    """Attach, update, or clear a reactive ``derivation`` spec on one layer.

    Passing ``kind=None`` clears ``layer["derivation"]`` and returns ``None``.
    For ``"vector-tool"``, layer-valued keys in ``parameters`` (``layer``,
    ``layers``, ``overlay``, etc.) resolve unique layer display names to layer
    ids (exact ids take precedence). For ``"sql-query"``, ``upstream_layer_ids``
    resolve the same way. For ``"model-graph"``, ``model_id`` resolves exact
    model ids first and unique model names second.

    Note: the stored ``layer["derivation"]`` preserves raw URLs/tokens so local
    execution remains functional; the returned copy is redacted via
    ``_redact_config``, ``validate_project`` flags credentials inside
    ``derivation``, and ``redact_credentials`` scrubs them on publish/export.
    """
    layer = find_layer(project, ref)
    if kind is None:
        extra = [
            name
            for name, val in (
                ("tool_id", tool_id),
                ("parameters", parameters),
                ("parameter_bindings", parameter_bindings),
                ("sql", sql),
                ("upstream_layer_ids", upstream_layer_ids),
                ("parameter_ids", parameter_ids),
                ("model_id", model_id),
                ("output_node_id", output_node_id),
            )
            if val is not None
        ]
        if engine != "duckdb":
            extra.append("engine")
        if auto_update is not True:
            extra.append("auto_update")
        if extra:
            raise ValueError(
                "set_layer_derivation(..., kind=None) clears the derivation and cannot be "
                f"combined with {', '.join(extra)}; specify kind='vector-tool', 'sql-query', "
                "or 'model-graph'."
            )
        layer.pop("derivation", None)
        return None

    resolved_parameters = copy.deepcopy(parameters) if isinstance(parameters, dict) else parameters
    if kind == "vector-tool" and isinstance(resolved_parameters, dict):
        for key in list(resolved_parameters):
            if key not in _VECTOR_TOOL_LAYER_PARAM_KEYS:
                continue
            val = resolved_parameters[key]
            if isinstance(val, str) and val.strip() and not val.startswith("$param:"):
                resolved_parameters[key] = _resolve_optional_layer_id(project, val.strip())
            elif isinstance(val, list):
                resolved_parameters[key] = [
                    _resolve_optional_layer_id(project, item.strip())
                    if isinstance(item, str) and item.strip() and not item.startswith("$param:")
                    else item
                    for item in val
                ]

    resolved_upstreams = upstream_layer_ids
    if kind == "sql-query" and isinstance(upstream_layer_ids, (list, tuple)):
        resolved_upstreams = [
            _resolve_optional_layer_id(project, uid.strip())
            if isinstance(uid, str) and uid.strip()
            else uid
            for uid in upstream_layer_ids
        ]

    resolved_model_id = model_id
    if kind == "model-graph" and isinstance(model_id, str) and model_id.strip():
        resolved_model_id = _resolve_optional_model_id(project, model_id.strip())

    spec = _project.layer_derivation(
        kind,
        tool_id=tool_id,
        parameters=resolved_parameters,
        parameter_bindings=parameter_bindings,
        sql=sql,
        engine=engine,
        upstream_layer_ids=resolved_upstreams,
        parameter_ids=parameter_ids,
        model_id=resolved_model_id,
        output_node_id=output_node_id,
        auto_update=auto_update,
    )
    layer["derivation"] = spec
    return _project._redact_config(spec)


# Shared geometry and local-vector helpers


def flatten_positions(coords: Any, out: list[tuple[float, float]]) -> None:
    """Collect finite 2D ``(x, y)`` positions from nested GeoJSON coordinate arrays."""
    if not isinstance(coords, list) or not coords:
        return
    first = coords[0]
    if isinstance(first, (int, float)) and not isinstance(first, bool):
        if len(coords) >= 2:
            second = coords[1]
            if isinstance(second, (int, float)) and not isinstance(second, bool):
                try:
                    x = float(first)
                    y = float(second)
                except OverflowError:
                    return
                if math.isfinite(x) and math.isfinite(y):
                    out.append((x, y))
        return
    for item in coords:
        flatten_positions(item, out)


def _collect_geometry_positions(geom: Any, out: list[tuple[float, float]]) -> None:
    """Recursively collect finite 2D positions from a GeoJSON geometry or collection."""
    if not isinstance(geom, dict):
        return
    if geom.get("type") == "GeometryCollection":
        for child in geom.get("geometries") or ():
            _collect_geometry_positions(child, out)
    else:
        flatten_positions(geom.get("coordinates"), out)


def feature_bbox(feature: dict[str, Any]) -> tuple[float, float, float, float] | None:
    """Compute the ``(minx, miny, maxx, maxy)`` bounding box of a GeoJSON feature."""
    geom = feature.get("geometry")
    if not isinstance(geom, dict):
        return None
    pts: list[tuple[float, float]] = []
    _collect_geometry_positions(geom, pts)
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def read_local_vector(
    path: Any,
    data_format: str | None = None,
    source_layer: str | None = None,
) -> dict[str, Any]:
    """Read a local vector file into an EPSG:4326 GeoJSON FeatureCollection via GeoPandas.

    GeoPandas is imported lazily so the rest of the package works without it.

    Args:
        path: Filesystem path to a vector file (Shapefile, GeoParquet,
            FlatGeobuf, GeoPackage, KML, ...).
        data_format: Optional format hint (e.g. ``"parquet"``) that overrides
            filename-suffix detection.
        source_layer: Optional layer/table name for multi-layer containers such
            as a GeoPackage.

    Returns:
        A GeoJSON FeatureCollection dict in EPSG:4326.

    Raises:
        ValueError: If the file does not exist or, after conversion to GeoJSON,
            exceeds the 50 MB size limit.
        ImportError: If GeoPandas is not installed.
    """
    file_path = Path(str(path)).expanduser()
    if not file_path.exists():
        raise ValueError(f"Vector file not found: {path}")
    try:
        import geopandas
    except ImportError as exc:
        raise ImportError(
            "Reading a local vector file requires GeoPandas. Install it with "
            "`pip install geopandas`, or pass a URL to a hosted dataset instead."
        ) from exc
    is_parquet = (data_format or "").lower() in ("parquet", "geoparquet") or (
        file_path.suffix.lower() in (".parquet", ".geoparquet", ".pq")
    )
    if is_parquet:
        if source_layer is not None:
            warnings.warn(
                "source_layer is ignored for (Geo)Parquet files; it only applies "
                "to multi-layer containers such as GeoPackage.",
                stacklevel=2,
            )
        gdf = geopandas.read_parquet(file_path)
    else:
        from ._datasets import safe_gdal_env

        with safe_gdal_env():
            gdf = geopandas.read_file(
                file_path, **({"layer": source_layer} if source_layer else {})
            )
    if gdf.crs is not None:
        gdf = gdf.to_crs(epsg=4326)
    geojson = gdf.to_json()
    if len(geojson.encode("utf-8")) > _project._MAX_GEOJSON_BYTES:
        raise ValueError(
            f"Vector file exceeds the 50 MB GeoJSON size limit after conversion: {path}"
        )
    return json.loads(geojson)


def reject_vrt_file(file: Path) -> None:
    """Reject GDAL/OGR VRT files by suffix or XML root element before GDAL opens them."""
    from ._datasets import reject_vrt_file as _reject_vrt_file

    _reject_vrt_file(file)


def load_vector_file_collection(
    src: Path,
    *,
    data_format: str | None = None,
    source_layer: str | None = None,
    lon_field: str | None = None,
    lat_field: str | None = None,
) -> dict[str, Any]:
    """Load a local vector file into a bounded EPSG:4326 GeoJSON FeatureCollection."""
    from ._datasets import load_vector_file_collection as _load_vector_file_collection

    return _load_vector_file_collection(
        src,
        data_format=data_format,
        source_layer=source_layer,
        lon_field=lon_field,
        lat_field=lat_field,
        max_file_bytes=MAX_PROJECT_BYTES,
    )


def inspect_dataset_file(
    file: Path,
    *,
    layer_name: str | None = None,
    lon_field: str | None = None,
    lat_field: str | None = None,
    sample_rows: int = 5,
) -> dict[str, Any]:
    """Inspect a local vector or raster geospatial file and return bounded metadata."""
    from ._datasets import inspect_dataset_file as _inspect_dataset_file

    return _inspect_dataset_file(
        file,
        layer_name=layer_name,
        lon_field=lon_field,
        lat_field=lat_field,
        sample_rows=sample_rows,
        max_file_bytes=MAX_PROJECT_BYTES,
    )
