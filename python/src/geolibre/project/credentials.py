"""Credential redaction for shared and exported projects."""

from __future__ import annotations

import base64
import copy
import html
import re
from typing import Any
from urllib.parse import quote, unquote, unquote_plus

from ._constants import _PROJECT_CONSTANTS


def _normalize_credential_name(name: str) -> str:
    """Fold the spellings of one credential name together.

    Mirrors ``normalizeCredentialName`` in ``packages/core/src/credentials.ts``
    so ``apiKey``, ``api_key``, ``api-key``, and ``APIKEY`` are one entry.

    Args:
        name: An object key or URL parameter name.

    Returns:
        The lowercased name with ``-`` and ``_`` removed.
    """
    return name.lower().replace("-", "").replace("_", "")


# Mirrors PROJECT_CREDENTIAL_FIELDS.layerConfiguration in
# packages/core/src/credentials.ts. Keep the two in sync: this module exists to
# keep the Python and JS project builders faithful to each other, and an entry
# missing here ships a credential the JS egress path would have stripped.
_CREDENTIAL_FIELD_NAMES = {
    _normalize_credential_name(name)
    for name in (
        "requestHeaders",
        "headers",
        "authorization",
        "apiKey",
        "apiKeys",
        "accessToken",
        "token",
        "password",
        "clientSecret",
        "connectionString",
        "secret",
        "bearer",
        "auth",
        "authKey",
        "sasToken",
        "subscriptionKey",
        "signature",
        "pwd",
    )
}


# Wider than the field registry by design, and for the same reason as the JS
# side: `key` and the Azure SAS positional parameters are credentials only
# inside a query string. As configuration field names they collide with ordinary
# state (`sr` is a spatial reference on an ArcGIS source).
_CREDENTIAL_URL_PARAMS = _CREDENTIAL_FIELD_NAMES | {
    _normalize_credential_name(name)
    for name in (
        "key",
        "tk",
        "sig",
        "se",
        "sp",
        "sv",
        "sr",
        "st",
        "skoid",
        "sktid",
        "skt",
        "ske",
        "sks",
        "skv",
        "scid",
        "awsaccesskeyid",
        "googleaccessid",
        "access_key",
        "secret_key",
        "private_key",
        "x-api-key",
    )
}


_MAX_REDACT_DEPTH = 12


# A header value that only names an environment variable (`Bearer ${TOKEN}`)
# carries no secret and survives redaction. Mirrors `isHeaderReferenceOnly` in
# packages/core/src/header-references.ts.
_HEADER_REFERENCE_ONLY = re.compile(r"(?:[A-Za-z][A-Za-z0-9._-]*\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}")


_HEADER_FIELD_NAMES = {"requestheaders", "headers"}

_EMBEDDED_URL_RE = re.compile(
    r"(?<=')[a-z][a-z0-9+.-]*://[^\s'<>]+"
    r'|(?<=")[a-z][a-z0-9+.-]*://[^\s"<>]+'
    r'|(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*://[^\s"<>]+',
    re.IGNORECASE,
)
_STANDALONE_URL_SCHEME_RE = re.compile(r"^[a-z][a-z0-9+.-]*://", re.IGNORECASE)
_WHITESPACE_OR_ANGLE_RE = re.compile(r"[\s<>]")


def _split_unbalanced_trailing_parens(url: str) -> tuple[str, str]:
    """Split unbalanced trailing ')' characters off an embedded URL match."""
    open_count = 0
    for ch in url:
        if ch == "(":
            open_count += 1
        elif ch == ")":
            open_count -= 1
    end = len(url)
    while open_count < 0 and end > 0 and url[end - 1] == ")":
        end -= 1
        open_count += 1
    return url[:end], url[end:]


def _redact_single_url(value: str) -> str:
    """Strip userinfo and credential parameters from a single URL-shaped string."""

    def keep_params(params: str) -> str:
        kept: list[str] = []
        for pair in params.split("&"):
            if not pair:
                continue
            raw_name = unquote_plus(pair.split("=", 1)[0]).lower()
            normalized = _normalize_credential_name(raw_name)
            if normalized in _CREDENTIAL_URL_PARAMS or normalized.startswith(("xamz", "xgoog")):
                continue
            kept.append(pair)
        return "&".join(kept)

    before_hash, separator, fragment = value.partition("#")
    orig_base, query_separator, query = before_hash.partition("?")
    base = orig_base
    scheme_index = base.find("://")
    if scheme_index != -1:
        authority_start = scheme_index + 3
        authority_end = base.find("/", authority_start)
        if authority_end == -1:
            authority_end = len(base)
        authority = base[authority_start:authority_end]
        if "@" in authority:
            base = base[:authority_start] + authority.rsplit("@", 1)[1] + base[authority_end:]
    kept_query = keep_params(query) if query_separator else None
    kept_fragment = (
        keep_params(fragment)
        if separator and "=" in fragment
        else (fragment if separator else None)
    )
    if (
        base == orig_base
        and (not query_separator or kept_query == query)
        and (not separator or kept_fragment == fragment)
    ):
        return value
    return (
        base
        + (f"?{kept_query}" if kept_query else "")
        + (f"#{kept_fragment}" if kept_fragment else "")
    )


def _redact_url(value: str) -> str:
    """Strip URL userinfo and credential parameters from standalone or inline URLs."""
    first_scheme = value.find("://")
    if first_scheme != -1:
        has_multiple_urls = value.find("://", first_scheme + 3) != -1
        is_standalone = (
            bool(_STANDALONE_URL_SCHEME_RE.match(value))
            and not _WHITESPACE_OR_ANGLE_RE.search(value)
            and not has_multiple_urls
        )
        if not is_standalone:

            def _replace(match: re.Match[str]) -> str:
                candidate, trailing = _split_unbalanced_trailing_parens(match.group(0))
                return _redact_single_url(candidate) + trailing

            return _EMBEDDED_URL_RE.sub(_replace, value)
    return _redact_single_url(value)


def _is_coordinate_tree(value: Any, _depth: int = 0) -> bool:
    """Return True if *value* is a nested list of finite/numeric GeoJSON coordinates."""
    if _depth > 8:
        return False
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return True
    return isinstance(value, list) and all(_is_coordinate_tree(item, _depth + 1) for item in value)


def _redact_config(value: Any, depth: int = 0) -> Any:
    """Return project configuration with credential-named fields removed."""
    if depth >= _MAX_REDACT_DEPTH:
        return None
    if isinstance(value, str):
        return _redact_url(value)
    if isinstance(value, list):
        return [_redact_config(item, depth + 1) for item in value]
    if not isinstance(value, dict):
        return copy.deepcopy(value)
    result: dict[str, Any] = {}
    for key, nested in value.items():
        if key == "coordinates" and isinstance(nested, list) and _is_coordinate_tree(nested):
            result[key] = copy.deepcopy(nested)
            continue
        name = _normalize_credential_name(key)
        if name in _HEADER_FIELD_NAMES and isinstance(nested, dict):
            kept = {
                header: header_value
                for header, header_value in nested.items()
                if isinstance(header_value, str)
                and _HEADER_REFERENCE_ONLY.fullmatch(header_value.strip())
            }
            if kept:
                result[key] = kept
            continue
        if name not in _CREDENTIAL_FIELD_NAMES:
            result[key] = _redact_config(nested, depth + 1)
    return result


def _publishable_plugin_settings(settings: dict[str, Any]) -> dict[str, Any]:
    """Keep only the plugin settings listed in PUBLISHABLE_PLUGIN_SETTINGS.

    What survives is still swept by :func:`_redact_config`, the same pass layer
    configuration gets, so a credentialed URL or a credential-named field
    inside a kept blob is scrubbed rather than trusted.

    Args:
        settings: The project's ``plugins.settings`` mapping.

    Returns:
        The publishable subset, scrubbed.
    """
    kept: dict[str, Any] = {}
    for plugin_id, value in settings.items():
        if plugin_id not in PUBLISHABLE_PLUGIN_SETTINGS:
            continue
        allowed = PUBLISHABLE_PLUGIN_SETTINGS[plugin_id]
        if allowed is None:
            kept[plugin_id] = _redact_config(value)
        elif isinstance(value, dict):
            # An unexpected shape is dropped rather than passed through.
            subset = {key: item for key, item in value.items() if key in allowed}
            if subset:
                kept[plugin_id] = _redact_config(subset)
    return kept


def redact_url(url: str) -> str:
    """Return a URL with its userinfo and credential parameters stripped.

    The public entry point to the sweep :func:`redact_credentials` applies to
    every URL it finds, for the single-value reads (:attr:`Map.basemap`) that
    hand one back rather than writing a whole project out.
    """
    return _redact_url(url)


#: The layer fields that can carry credentials: request headers, signed URLs,
#: and API keys all live under these. ``connection.lastError`` is free-form text
#: taken from a caught error, which a future refresh path could easily build
#: from the request URL. Sweeping it costs nothing and keeps the no-secret
#: guarantee from depending on how an error message is worded.
_LAYER_CREDENTIAL_FIELDS = (
    "source",
    "metadata",
    "sourcePath",
    "connection",
    "streaming",
    "derivation",
)


_GEOJSON_PAYLOAD_TYPES = frozenset({"FeatureCollection", "Feature", "GeometryCollection"})
_GEOJSON_DATA_KEYS = frozenset(
    {"type", "features", "geometry", "properties", "id", "bbox", "crs", "geometries", "coordinates"}
)


def _is_geojson_payload(value: Any) -> bool:
    """Return True when *value* looks like a GeoJSON feature/collection payload."""
    return isinstance(value, dict) and value.get("type") in _GEOJSON_PAYLOAD_TYPES


def _preserve_layer_geojson_payload(value: dict[str, Any], depth: int = 0) -> dict[str, Any]:
    """Return a detached layer GeoJSON payload keeping feature properties intact.

    Non-standard extra keys attached to the GeoJSON object or individual
    Feature entries are still swept through :func:`_redact_config`, while
    standard GeoJSON fields (including user feature ``properties``) are
    preserved verbatim.
    """
    result: dict[str, Any] = {}
    for key, nested in value.items():
        if key == "features" and isinstance(nested, list):
            if depth >= _MAX_REDACT_DEPTH:
                result[key] = []
            else:
                result[key] = [
                    _preserve_layer_geojson_payload(item, depth + 1)
                    if isinstance(item, dict)
                    else copy.deepcopy(item)
                    for item in nested
                ]
        elif key in _GEOJSON_DATA_KEYS:
            result[key] = copy.deepcopy(nested)
        else:
            name = _normalize_credential_name(key)
            if name not in _CREDENTIAL_FIELD_NAMES:
                result[key] = _redact_config(nested, depth + 1)
    return result


def _redact_layer_config_field(field: str, value: Any) -> Any:
    """Redact one layer config field while preserving layer GeoJSON feature data."""
    if field == "source" and _is_geojson_payload(value):
        return _preserve_layer_geojson_payload(value, 0)
    if (
        field == "metadata"
        and isinstance(value, dict)
        and _is_geojson_payload(value.get("embeddedGeoJSON"))
    ):
        swept = _redact_config({k: v for k, v in value.items() if k != "embeddedGeoJSON"})
        if isinstance(swept, dict):
            swept["embeddedGeoJSON"] = _preserve_layer_geojson_payload(value["embeddedGeoJSON"], 1)
            return swept
    if field == "source" and isinstance(value, dict) and _is_geojson_payload(value.get("data")):
        swept = _redact_config({k: v for k, v in value.items() if k != "data"})
        if isinstance(swept, dict):
            swept["data"] = _preserve_layer_geojson_payload(value["data"], 1)
            return swept
    return _redact_config(value)


_EMBEDDED_SVG_DATA_URL_RE = re.compile(r"data:image/svg\+xml[^\s\"'<>]*", re.IGNORECASE)


def _escape_svg_url(url: str, quote_char: str) -> str:
    """Escape a redacted URL for safe re-insertion into an SVG attribute."""
    escaped = url.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    if quote_char == '"':
        escaped = escaped.replace('"', "&quot;")
    elif quote_char == "'":
        escaped = escaped.replace("'", "&#39;")
    return escaped


def _redact_inline_svg(markup: str, _depth: int = 0) -> str:
    """Redact credentialed URLs and nested SVG data URLs inside inline SVG markup."""
    result = markup
    if "://" in result:

        def _replace(match: re.Match[str]) -> str:
            raw = match.group(0)
            start = match.start()
            quote_char = result[start - 1] if start > 0 and result[start - 1] in ('"', "'") else ""
            candidate, trailing = _split_unbalanced_trailing_parens(raw)
            decoded = html.unescape(candidate)
            redacted = _redact_single_url(decoded)
            if redacted == decoded:
                return raw
            return _escape_svg_url(redacted, quote_char) + trailing

        result = _EMBEDDED_URL_RE.sub(_replace, result)
    if "data:" in result.lower():

        def _replace_data_url(match: re.Match[str]) -> str:
            raw = match.group(0)
            start = match.start()
            quote_char = result[start - 1] if start > 0 and result[start - 1] in ('"', "'") else ""
            candidate, trailing = _split_unbalanced_trailing_parens(raw)
            decoded = html.unescape(candidate)
            redacted = _redact_svg_value(decoded, _depth + 1)
            if redacted == decoded:
                return raw
            return _escape_svg_url(redacted, quote_char) + trailing

        result = _EMBEDDED_SVG_DATA_URL_RE.sub(_replace_data_url, result)
    return result


def _redact_svg_value(value: str, _depth: int = 0) -> str:
    """Redact credentials in a ``markerSvg`` / ``fillPatternSvg`` value."""
    stripped = value.lstrip()
    if stripped.lower().startswith("data:"):
        header, sep, payload = value.partition(",")
        if not sep:
            return value
        media_spec = header.lstrip()[5:].lower()
        media_parts = [part.strip() for part in media_spec.split(";")]
        if not media_parts or media_parts[0] != "image/svg+xml":
            return value
        if _depth >= _MAX_REDACT_DEPTH:
            return ""
        if "base64" in media_parts[1:]:
            try:
                raw_bytes = base64.b64decode(unquote(payload), validate=False)
                encoding = "utf-16" if raw_bytes.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8"
                decoded = raw_bytes.decode(encoding)
            except (ValueError, UnicodeDecodeError):
                # Fail closed rather than exporting an uninspected SVG payload.
                return ""
            redacted = _redact_inline_svg(decoded, _depth + 1)
            if redacted == decoded:
                return value
            reencoded = base64.b64encode(redacted.encode(encoding)).decode("ascii")
            return f"{header},{reencoded}"
        decoded = unquote(payload)
        redacted = _redact_inline_svg(decoded, _depth + 1)
        if redacted == decoded:
            return value
        # Escape '?' as %3F so subsequent URL parsers do not split on it.
        quoted = quote(redacted, safe="-_.~!*'();:@&=+$,/")
        return f"{header},{quoted}"
    if "<" in value:
        return _redact_inline_svg(value, _depth)
    return _redact_url(value)


def _sweep_style_svg_urls(style: Any) -> None:
    """Redact standalone, data-URL, or embedded credential URLs in custom SVG style fields."""
    if not isinstance(style, dict):
        return
    for field in ("markerSvg", "fillPatternSvg"):
        if isinstance(style.get(field), str):
            style[field] = _redact_svg_value(style[field])


def _sweep_layer_credentials(layer: dict[str, Any]) -> None:
    """Redact a layer's credential-bearing config fields in place."""
    for field in _LAYER_CREDENTIAL_FIELDS:
        if field in layer:
            layer[field] = _redact_layer_config_field(field, layer[field])
    descriptive = layer.get("descriptiveMetadata")
    if isinstance(descriptive, dict):
        links = descriptive.get("links")
        if isinstance(links, list):
            for link in links:
                if isinstance(link, dict) and isinstance(link.get("href"), str):
                    link["href"] = _redact_url(link["href"])
    _sweep_style_svg_urls(layer.get("style"))


def redact_layer_field(value: Any) -> Any:
    """Return one of a layer's config fields, detached and swept.

    The single-field counterpart to :func:`redact_layer`, for a read that wants
    only ``source`` and should not pay to copy an inlined GeoJSON blob first.
    """
    return _redact_layer_config_field("source", value)


def redact_layer(layer: dict[str, Any]) -> dict[str, Any]:
    """Return a detached copy of one layer, safe to display or hand to others.

    The same sweep :func:`redact_credentials` applies to every layer, for the
    single-layer reads (:attr:`Layer.source`, :attr:`Layer.data`) that hand a
    layer record back to a caller rather than writing a whole project out.
    """
    safe = copy.deepcopy(layer)
    _sweep_layer_credentials(safe)
    return safe


def _redact_model_graph(graph: dict[str, Any]) -> None:
    """Scrub credentials from every node's ``parameters`` in a detached model graph."""
    nodes = graph.get("nodes")
    if not isinstance(nodes, (list, tuple)):
        return
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if "parameters" in node:
            node["parameters"] = _redact_config(node["parameters"])
        body = node.get("body")
        if isinstance(body, dict):
            _redact_model_graph(body)


def redact_model(model: dict[str, Any]) -> dict[str, Any]:
    """Return a detached copy of one Model Builder record with parameters scrubbed."""
    safe = copy.deepcopy(model)
    steps = safe.get("steps")
    if isinstance(steps, (list, tuple)):
        for step in steps:
            if isinstance(step, dict) and "parameters" in step:
                step["parameters"] = _redact_config(step["parameters"])
    graph = safe.get("graph")
    if isinstance(graph, dict):
        _redact_model_graph(graph)
    return safe


def redact_app_parameter(param: dict[str, Any]) -> dict[str, Any]:
    """Return a detached copy of one ``AppParameter`` with credential-like values scrubbed."""
    return _redact_config(param)


def redact_credentials(
    project: dict[str, Any], *, strip_non_exportable: bool = True
) -> dict[str, Any]:
    """Return a detached project safe to publish, export, or hand to others.

    Redacts credentials across layers, basemap/map style URLs (including
    ``mapboxStyleUrl`` and ``terrainSource``), geocoder settings, plugin
    manifest URLs, and secret environment variables. When
    ``strip_non_exportable`` is ``True`` (the default), inline GeoJSON data on
    layers with ``capabilities.export == False`` is also removed; pass
    ``strip_non_exportable=False`` for read-only in-session previews that still
    need inline geometry.
    """
    safe = copy.deepcopy(project)
    if isinstance(safe.get("basemapStyleUrl"), str):
        safe["basemapStyleUrl"] = _redact_url(safe["basemapStyleUrl"])
    overview_map = safe.get("overviewMap")
    if isinstance(overview_map, dict) and isinstance(overview_map.get("basemapStyleUrl"), str):
        overview_map["basemapStyleUrl"] = _redact_url(overview_map["basemapStyleUrl"])
    preferences = safe.get("preferences")
    if isinstance(preferences, dict):
        # Only rows explicitly marked non-secret travel (same rule as the app's
        # redactProjectCredentials); everything else is a credential.
        variables = preferences.get("environmentVariables")
        preferences["environmentVariables"] = (
            [v for v in variables if isinstance(v, dict) and v.get("secret") is False]
            if isinstance(variables, list)
            else []
        )
        geocoding = preferences.get("geocoding")
        if isinstance(geocoding, dict):
            geocoding["apiKeys"] = {}
            for field in ("forwardEndpoint", "reverseEndpoint"):
                if isinstance(geocoding.get(field), str):
                    geocoding[field] = _redact_url(geocoding[field])
            if "locators" in geocoding and geocoding["locators"] is not None:
                geocoding["locators"] = _redact_config(geocoding["locators"])
        map_prefs = preferences.get("map")
        if isinstance(map_prefs, dict):
            for field in ("mapboxStyleUrl", "terrainSource"):
                if isinstance(map_prefs.get(field), str):
                    map_prefs[field] = _redact_url(map_prefs[field])
    layers = safe.get("layers")
    if isinstance(layers, list):
        for layer in layers:
            if not isinstance(layer, dict):
                continue
            _sweep_layer_credentials(layer)
            # Mirror packages/core/src/credentials.ts: strip carried feature
            # data when the layer marks export as disallowed (skipped for
            # in-session read-only previews that need inline geometry).
            capabilities = layer.get("capabilities")
            if (
                strip_non_exportable
                and isinstance(capabilities, dict)
                and capabilities.get("export") is False
            ):
                layer.pop("geojson", None)
                layer_metadata = layer.get("metadata")
                if isinstance(layer_metadata, dict):
                    layer_metadata.pop("embeddedGeoJSON", None)
    plugins = safe.get("plugins")
    if isinstance(plugins, dict):
        manifest_urls = plugins.get("manifestUrls")
        if isinstance(manifest_urls, list):
            plugins["manifestUrls"] = [
                _redact_url(url) if isinstance(url, str) else url for url in manifest_urls
            ]
        # Drop every plugin's settings except the first-party map controls; see
        # PUBLISHABLE_PLUGIN_SETTINGS. Wiping these too silently stripped the
        # legend, colorbar, and swipe from every exported and saved project.
        settings = plugins.get("settings")
        plugins["settings"] = (
            _publishable_plugin_settings(settings) if isinstance(settings, dict) else {}
        )
    models = safe.get("models")
    if isinstance(models, list):
        safe["models"] = [
            redact_model(model) if isinstance(model, dict) else model for model in models
        ]
    processing_models = safe.get("processingModels")
    if isinstance(processing_models, list):
        safe["processingModels"] = [
            redact_model(model) if isinstance(model, dict) else model for model in processing_models
        ]
    app_parameters = safe.get("appParameters")
    if isinstance(app_parameters, list):
        safe["appParameters"] = [
            redact_app_parameter(param) if isinstance(param, dict) else param
            for param in app_parameters
        ]
    for section in ("storymap", "processingHistory", "obia"):
        if section in safe and safe[section] is not None:
            safe[section] = _redact_config(safe[section])
    style_library = safe.get("styleLibrary")
    if isinstance(style_library, list):
        for entry in style_library:
            if isinstance(entry, dict):
                _sweep_style_svg_urls(entry.get("style"))
    styles_map = safe.get("styles")
    if isinstance(styles_map, dict):
        for style in styles_map.values():
            _sweep_style_svg_urls(style)
    if "metadata" in safe:
        safe["metadata"] = _redact_config(safe["metadata"])
    return safe


#: Plugin settings that survive :func:`redact_credentials`, as plugin id to the
#: sub-keys kept from its blob (``None`` keeps the whole blob). A plugin's
#: settings are free-form and a third-party plugin can keep an API key there, so
#: the default is to drop all of it. What is listed here is map-control
#: *composition* — the swipe split, legend entries and colors, the colorbar's
#: range and ramp — which is what a saved or exported project needs in order to
#: render the same map it was built as, and is structured rather than free text.
#:
#: The components plugin's ``html`` sub-key is deliberately absent: it holds a
#: custom HTML panel the user authored by hand, so it can carry anything,
#: including a URL with a token in it. It is dropped like any unknown blob.
#: Loaded from ``project-constants.json`` (shared with ``@geolibre/core``).
PUBLISHABLE_PLUGIN_SETTINGS: dict[str, tuple[str, ...] | None] = {
    plugin_id: tuple(keys) if isinstance(keys, list) else None
    for plugin_id, keys in _PROJECT_CONSTANTS["PUBLISHABLE_PLUGIN_SETTINGS"].items()
}
