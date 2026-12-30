"""Builders for GeoLibre project (`.geolibre.json`) dicts and their layers.

The shapes here mirror the TypeScript interfaces in
``packages/core/src/types.ts`` and ``packages/core/src/project.ts``. Keeping the
Python builders faithful to those interfaces is what lets the embedded app load
a project produced entirely from Python.
"""

from __future__ import annotations

import copy
from typing import Any

from ..basemaps import DEFAULT_BASEMAP
from ._constants import (
    _PROJECT_CONSTANTS,
)
from .credentials import (
    _CREDENTIAL_FIELD_NAMES,
    _CREDENTIAL_URL_PARAMS,
    _EMBEDDED_SVG_DATA_URL_RE,
    _EMBEDDED_URL_RE,
    _GEOJSON_DATA_KEYS,
    _GEOJSON_PAYLOAD_TYPES,
    _HEADER_FIELD_NAMES,
    _HEADER_REFERENCE_ONLY,
    _LAYER_CREDENTIAL_FIELDS,
    _MAX_REDACT_DEPTH,
    _STANDALONE_URL_SCHEME_RE,
    _WHITESPACE_OR_ANGLE_RE,
    PUBLISHABLE_PLUGIN_SETTINGS,
    _escape_svg_url,
    _is_coordinate_tree,
    _is_geojson_payload,
    _normalize_credential_name,
    _preserve_layer_geojson_payload,
    _publishable_plugin_settings,
    _redact_config,
    _redact_inline_svg,
    _redact_layer_config_field,
    _redact_model_graph,
    _redact_single_url,
    _redact_svg_value,
    _redact_url,
    _split_unbalanced_trailing_parens,
    _sweep_layer_credentials,
    _sweep_style_svg_urls,
    redact_app_parameter,
    redact_credentials,
    redact_layer,
    redact_layer_field,
    redact_model,
    redact_url,
)
from .expressions import (
    _LEVEL_MAX_RANGE_STEPS,
    _LEVEL_NUMBER,
    _LEVEL_RANGE,
    _POLYMORPHIC_OPERATORS,
    FILTER_EXPRESSION_OPERATORS,
    LEVEL_FILTER_MODES,
    _level_label,
    _parse_expression,
    _parse_expression_checked,
    _polymorphic_branches,
    _yields_boolean,
    filter_expression,
    level_filter,
    level_value_matches,
    parse_level_value,
)
from .fetch import (
    _GEOJSON_OPENER,
    _MAX_GEOJSON_BYTES,
    _assert_public_url,
    _is_public_ip,
    _PublicOnlyRedirectHandler,
    load_featurecollection,
)
from .interactive import (
    _ISO_DAY_RE,
    BIVARIATE_GRID_SIZES,
    BIVARIATE_METHODS,
    BIVARIATE_PALETTE_4X4,
    BIVARIATE_PALETTE_IDS,
    BIVARIATE_PALETTES_3X3,
    LAYER_DERIVATION_KINDS,
    QUICK_FILTER_DATE_KINDS,
    QUICK_FILTER_KINDS,
    QUICK_FILTER_TEXT_OPERATORS,
    VECTOR_TOOL_LAYER_PARAM_KEYS,
    _compute_bivariate_breaks,
    _finite_bound,
    _lerp_finite,
    _normalize_string_list,
    _normalize_string_mapping,
    _to_strict_finite,
    _validate_iso_day,
    build_bivariate_style,
    coerce_quick_filter,
    layer_derivation,
    quick_filter,
)
from .layers import (
    DEFAULT_LAYER_STYLE,
    _assert_no_url_userinfo,
    _layer_base,
    geojson_layer,
    layer_group,
    pmtiles_layer,
    sql_query_layer,
    tile_layer,
    vector_layer,
    vector_tiles_layer,
    video_layer,
)
from .layout import (
    _CORNERS,
    _INDICATOR_AGGREGATIONS,
    _PAGE_FILTERS,
    _SNAKE_TO_CAMEL,
    _WIDGET_AGGREGATIONS,
    _WIDGET_OPTION_KEYS,
    _WIDGET_STRING_FIELDS,
    _WIDGET_TYPE_ONLY_OPTIONS,
    DASHBOARD_WIDGET_TYPES,
    DEFAULT_DASHBOARD_COLUMNS,
    MAX_DASHBOARD_COLUMNS,
    MIN_DASHBOARD_COLUMNS,
    PRINT_LAYOUT_CHOICES,
    PRINT_LAYOUT_DEFAULTS,
    PRINT_LAYOUT_LAYER_FIELDS,
    PRINT_LAYOUT_RANGES,
    _camel,
    _print_layout_frame,
    _print_layout_number,
    dashboard_widget,
    print_layout_settings,
)
from .metadata import (
    _METADATA_DATE_RE,
    _METADATA_DATETIME_RE,
    _METADATA_EMAIL_RE,
    _METADATA_LINK_PROTOCOLS,
    _METADATA_TEXT_KEYS,
    _clean_text,
    _is_valid_metadata_url,
    _metadata_instant,
    is_valid_metadata_date,
    layer_metadata,
    normalize_layer_metadata,
)
from .models import (
    _MODEL_UNSET,
    APP_PARAMETER_ID_RE,
    APP_PARAMETER_TYPES,
    MAX_MODEL_BODY_DEPTH,
    MODEL_NODE_KINDS,
    MODEL_TOOL_PROVIDERS,
    _model_finite_number,
    _model_non_empty_str,
    _normalize_aoi_geometry,
    _parse_date_pair,
    _validate_aoi_ring,
    app_parameter,
    coerce_app_parameter,
    model_graph_edge,
    model_graph_node,
    processing_model,
    processing_model_graph,
    processing_model_step,
)
from .plugins import (
    COMPONENTS_PLUGIN_ID,
    CONTROL_POSITIONS,
    DEFAULT_ACTIVE_PLUGIN_IDS,
    PLUGIN_STATE_IDS,
    SWIPE_PLUGIN_ID,
    colorbar_gui_entry,
    colorbar_gui_state,
    ensure_plugins_block,
    json_compatible,
    legend_gui_entry,
    legend_gui_state,
    set_plugin_state,
    swipe_state,
)
from .popups import (
    _POPUP_CONFIG_ARGUMENTS,
    _POPUP_CONFIG_KEYS,
    _POPUP_FIELD_KEYS,
    MARKER_SHAPES,
    POPUP_DATE_FORMATS,
    POPUP_FIELD_KINDS,
    POPUP_IMAGE_HEIGHT_RANGE,
    POPUP_MAX_WIDTH_RANGE,
    POPUP_RANK_ORDERS,
    _assert_tooltip_can_render,
    _coerce_popup_field,
    _normalize_key,
    _popup_boolean,
    _popup_pixel_size,
    apply_tooltip,
    normalize_hex_color,
    normalize_popup,
    popup_config,
    popup_field,
)
from .raster import (
    _ASSET_BAND_REFERENCE,
    _DATE_ONLY,
    _DATETIME_BOUND_ERROR,
    _RFC3339_DATETIME,
    PLANETARY_COMPUTER_SOURCE_KIND,
    _finite_number,
    _format_number,
    _is_zarr_selector_value,
    _planetary_computer_datetime,
    _resolve_bounds,
    cog_layer,
    planetary_computer_layer,
    zarr_layer,
)
from .scene import (
    _BOX_STATUSES,
    _I3S_SCENE_SERVER_PATH_RE,
    _MAX_BOX_ATTRIBUTES,
    _MAX_VECTOR_VERTICES,
    _VECTOR_KINDS,
    ARCGIS_I3S_SOURCE_KIND,
    CESIUM_ION_SOURCE_KIND,
    CUSTOM_CLASS_MAX,
    CUSTOM_CLASS_MIN,
    CZML_SOURCE_KIND,
    LIDAR_SOURCE_KIND,
    MAX_POINT_LABEL_BYTES,
    MAX_POINT_LABEL_EDITS,
    MAX_POINT_LABEL_NODE_BYTES,
    POINT_CLOUD_ANNOTATION_PLUGIN_ID,
    _box_attributes,
    _box_status,
    _clip_utf16,
    _decode_label_sources,
    _decode_point_label_node_sized,
    _hex_color,
    _i3s_scene_layer,
    _point_cloud_vectors,
    apply_point_labels,
    cesium_ion_layer,
    cesium_kml_layer,
    czml_layer,
    decode_point_label_node,
    is_i3s_scene_layer_url,
    lidar_layer,
    point_cloud_annotations,
    point_cloud_class_schema,
    three_d_tiles_layer,
)
from .services import (
    _ARCGIS_EXPORT_TILE_SIZE,
    _ARCGIS_STYLE_LIMIT,
    _ENCODE_URI_SAFE,
    _EPSG_CODE,
    _WFS_OPERATION_KEYS,
    _WFS_VERSION_PATTERNS,
    _WMS_GETMAP_KEYS,
    ARCGIS_SERVICES,
    WMS_CRS,
    _append_query,
    _arcgis_export_tile_url,
    _drop_query_keys,
    _finite_float,
    _load_arcgis_cached_source,
    _normalize_wms_crs,
    _normalize_wms_version,
    _read_public_arcgis_json,
    _refuse_non_json_number,
    _resolve_wfs_version,
    arcgis_layer,
    arcgis_vector_tile_layer,
    wfs_getfeature_url,
    wfs_layer,
    wms_layer,
    wmts_layer,
)
from .story import (
    _STORY_SETTINGS,
    DEFAULT_STORY_MAP,
    MAX_BOOKMARKS,
    STORY_ALIGNMENTS,
    STORY_ANIMATIONS,
    STORY_INSET_POSITIONS,
    STORY_SETTING_NAMES,
    STORY_SLIDE_MODES,
    STORY_THEMES,
    _opacity_changes,
    _story_number,
    bookmark,
    bookmark_folder,
    story_chapter,
    story_map_settings,
)
from .streaming import (
    _STREAMING_ABSOLUTE_URI_SCHEME_RE,
    STREAMING_GEOFENCE_KINDS,
    STREAMING_PROTOCOL_SCHEMES,
    STREAMING_PROTOCOLS,
    _coerce_streaming_geofences,
    _streaming_positive_int,
    _streaming_positive_number,
    _streaming_wgs84_pair,
    streaming_geofence,
    streaming_layer,
)
from .styles import (
    _LABEL_ENUMS,
    _LABEL_OPTIONS,
    DEFAULT_LABEL_STYLE,
    LABEL_ANCHORS,
    LABEL_DEDUPE_MODES,
    LABEL_NUMBER_LOCALES,
    LABEL_OPTION_NAMES,
    LABEL_PLACEMENTS,
    LABEL_TRANSFORMS,
    _label_value,
    label_style,
    marker_style,
)

PROJECT_VERSION: str = _PROJECT_CONSTANTS["PROJECT_VERSION"]

#: Canonical GeoLibre layer types, loaded from ``project-constants.json``
#: (synced with ``packages/core/src/project-constants.json``).
LAYER_TYPES: tuple[str, ...] = tuple(_PROJECT_CONSTANTS["LAYER_TYPES"])

#: Layer types that support vector styling in MCP preview surfaces, loaded
#: from ``project-constants.json`` (shared with ``@geolibre/core``).
PREVIEW_VECTOR_STYLE_TYPES: frozenset[str] = frozenset(
    _PROJECT_CONSTANTS["PREVIEW_VECTOR_STYLE_TYPES"]
)


# Loaded from project-constants.json (synced with packages/core/src/project-constants.json).
DEFAULT_PROJECT_PREFERENCES: dict[str, Any] = copy.deepcopy(
    _PROJECT_CONSTANTS["DEFAULT_PROJECT_PREFERENCES"]
)

# Built-in vector/raster color ramps shared with @geolibre/core.
VECTOR_COLOR_RAMPS: tuple[dict[str, Any], ...] = tuple(
    copy.deepcopy(_PROJECT_CONSTANTS["VECTOR_COLOR_RAMPS"])
)


def default_map_view() -> dict[str, Any]:
    """Return the app's default camera (createDefaultMapView in project.ts)."""
    return {"center": [-100, 40], "zoom": 2, "bearing": 0, "pitch": 0}


def build_empty_project(
    name: str = "Untitled Project",
    *,
    center: list[float] | tuple[float, float] | None = None,
    zoom: float | None = None,
    basemap_url: str | None = None,
    renderer: str = "maplibre",
) -> dict[str, Any]:
    """Build an empty GeoLibre project dict.

    Args:
        name: Project display name.
        center: Optional ``[lng, lat]`` map center.
        zoom: Optional initial zoom level.
        basemap_url: Optional MapLibre style URL; defaults to the app default.
        renderer: ``"maplibre"`` (default), ``"cesium"``, ``"mapbox"``, or ``"arcgis"``.

    Returns:
        A project dict ready to be assigned to the widget's ``project`` trait.
    """
    if renderer not in {"maplibre", "cesium", "mapbox", "arcgis"}:
        raise ValueError("renderer must be maplibre, cesium, mapbox, or arcgis")
    map_view = default_map_view()
    if center is not None:
        if len(center) != 2:
            raise ValueError("center must be a [lng, lat] sequence with exactly 2 elements")
        map_view["center"] = [float(center[0]), float(center[1])]
    if zoom is not None:
        map_view["zoom"] = float(zoom)
    return {
        "version": PROJECT_VERSION,
        **({"primaryRenderer": renderer} if renderer != "maplibre" else {}),
        "name": name,
        "mapView": map_view,
        "basemapStyleUrl": basemap_url or DEFAULT_BASEMAP,
        "basemapVisible": True,
        "basemapOpacity": 1,
        "layers": [],
        "styles": {},
        "preferences": copy.deepcopy(DEFAULT_PROJECT_PREFERENCES),
        "metadata": {},
    }
