"""Streaming / digital twin layer builders (WebSocket, SSE, MQTT, OGC SensorThings).

Mirrors ``StreamingLayerConfig`` and ``StreamingGeofence`` in
``packages/core/src/streaming-layer.ts`` and ``GeoLibreLayer.streaming`` in
``packages/core/src/types/layer.ts``.
"""

from __future__ import annotations

import copy
import math
import re
import uuid
from typing import Any
from urllib.parse import urlsplit

from .fetch import load_featurecollection
from .layers import _assert_no_url_userinfo, _layer_base

STREAMING_PROTOCOLS: tuple[str, ...] = ("websocket", "sse", "mqtt", "sensorthings")

STREAMING_PROTOCOL_SCHEMES: dict[str, tuple[str, ...]] = {
    "websocket": ("ws", "wss"),
    "sse": ("http", "https"),
    "mqtt": ("ws", "wss", "mqtt", "mqtts"),
    "sensorthings": ("http", "https"),
}

STREAMING_GEOFENCE_KINDS: tuple[str, ...] = ("polygon", "circle")

_STREAMING_ABSOLUTE_URI_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")


def _streaming_wgs84_pair(coord: Any, label: str) -> list[float]:
    """Validate and coerce a ``[lon, lat]`` coordinate pair."""
    if not isinstance(coord, (list, tuple)) or len(coord) != 2:
        raise ValueError(f"{label} must be a [lon, lat] pair")
    lon, lat = coord[0], coord[1]
    if (
        isinstance(lon, bool)
        or isinstance(lat, bool)
        or not isinstance(lon, (int, float))
        or not isinstance(lat, (int, float))
    ):
        raise ValueError(f"{label} coordinates must be finite numbers")
    lon_f, lat_f = float(lon), float(lat)
    if not (math.isfinite(lon_f) and math.isfinite(lat_f)):
        raise ValueError(f"{label} coordinates must be finite numbers")
    if not (-180.0 <= lon_f <= 180.0 and -90.0 <= lat_f <= 90.0):
        raise ValueError(f"{label} coordinates must be within WGS84 bounds")
    return [lon_f, lat_f]


def _streaming_positive_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{label} must be a positive integer")
    return value


def _streaming_positive_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} must be a positive finite number")
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise ValueError(f"{label} must be a positive finite number")
    return number


def streaming_geofence(
    name: str,
    kind: str,
    *,
    ring: list[list[float]] | tuple[tuple[float, float], ...] | None = None,
    center: list[float] | tuple[float, float] | None = None,
    radius_meters: float | None = None,
    geofence_id: str | None = None,
) -> dict[str, Any]:
    """Build one ``StreamingGeofence`` record (polygon or circle).

    Args:
        name: Human-readable geofence label.
        kind: ``"polygon"`` or ``"circle"``.
        ring: Exterior ring of ``[lon, lat]`` positions (at least 3) for polygon
            geofences.
        center: ``[lon, lat]`` center for circle geofences.
        radius_meters: Positive radius in meters for circle geofences.
        geofence_id: Optional explicit id; a UUID is generated when omitted.

    Returns:
        A canonical ``StreamingGeofence`` dict.
    """
    if not isinstance(name, str) or not name.strip():
        raise ValueError("geofence name must be a non-empty string")
    if kind not in STREAMING_GEOFENCE_KINDS:
        raise ValueError(f"geofence kind must be one of {STREAMING_GEOFENCE_KINDS}, got {kind!r}")
    if geofence_id is not None and (not isinstance(geofence_id, str) or not geofence_id.strip()):
        raise ValueError("geofence_id must be a non-empty string")
    gid = geofence_id.strip() if isinstance(geofence_id, str) else str(uuid.uuid4())
    clean_name = name.strip()

    if kind == "polygon":
        if not isinstance(ring, (list, tuple)) or len(ring) < 3:
            raise ValueError("polygon geofence requires a ring with at least 3 [lon, lat] pairs")
        coords = [_streaming_wgs84_pair(pt, f"geofence ring[{i}]") for i, pt in enumerate(ring)]
        return {"id": gid, "name": clean_name, "kind": "polygon", "ring": coords}

    if center is None:
        raise ValueError("circle geofence requires center=[lon, lat]")
    if radius_meters is None:
        raise ValueError("circle geofence requires radius_meters > 0")
    return {
        "id": gid,
        "name": clean_name,
        "kind": "circle",
        "center": _streaming_wgs84_pair(center, "geofence center"),
        "radiusMeters": _streaming_positive_number(radius_meters, "radius_meters"),
    }


def _coerce_streaming_geofences(geofences: Any) -> list[dict[str, Any]]:
    if not isinstance(geofences, (list, tuple)):
        raise ValueError("geofences must be a list of geofence objects")
    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, entry in enumerate(geofences):
        if not isinstance(entry, dict):
            raise ValueError(f"geofences[{idx}] must be an object")
        kind = entry.get("kind")
        name = entry.get("name")
        gid = entry.get("id")
        radius = entry.get("radiusMeters")
        if radius is None:
            radius = entry.get("radius_meters")
        fence = streaming_geofence(
            name=name,  # type: ignore[arg-type]
            kind=kind,  # type: ignore[arg-type]
            ring=entry.get("ring"),
            center=entry.get("center"),
            radius_meters=radius,
            geofence_id=gid,
        )
        if fence["id"] in seen_ids:
            raise ValueError(f"duplicate geofence id: {fence['id']!r}")
        seen_ids.add(fence["id"])
        normalized.append(fence)
    return normalized


def streaming_layer(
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
    **style: Any,
) -> dict[str, Any]:
    """Build a real-time ``"streaming"`` layer (WebSocket, SSE, MQTT, or OGC SensorThings).

    Args:
        name: Layer display name.
        protocol: One of ``"websocket"``, ``"sse"``, ``"mqtt"``, ``"sensorthings"``.
        url: Endpoint URL whose scheme matches ``protocol``. Must not embed
            username/password userinfo.
        topic: Optional MQTT topic or SensorThings relative datastream path/query.
        entity_id_field: Property name identifying each tracked entity
            (defaults to ``"id"`` in the app).
        timestamp_field: Property name containing observation timestamps
            (defaults to ``"timestamp"`` in the app).
        trail_max_points: Maximum ring-buffer trail positions per entity (>= 1).
        max_entities: Maximum simultaneous tracked entities (>= 1).
        temporal_window_ms: Optional sliding temporal window in milliseconds (> 0).
        poll_interval_ms: Optional HTTP polling interval in milliseconds (> 0)
            for SensorThings streams.
        geofences: Optional list of polygon/circle geofence dicts for enter/exit
            alerts.
        data: Optional initial GeoJSON snapshot; defaults to an empty
            FeatureCollection.
        **style: Style overrides merged into the default layer style.

    Returns:
        A canonical ``"streaming"`` layer dict for the project's ``layers`` array.
    """
    if not isinstance(name, str) or not name.strip():
        raise ValueError("name must be a non-empty string")
    if protocol not in STREAMING_PROTOCOLS:
        raise ValueError(f"protocol must be one of {STREAMING_PROTOCOLS}, got {protocol!r}")
    if not isinstance(url, str) or not url.strip():
        raise ValueError("url must be a non-empty string")
    clean_url = url.strip()
    _assert_no_url_userinfo(clean_url)
    parsed = urlsplit(clean_url)
    allowed_schemes = STREAMING_PROTOCOL_SCHEMES[protocol]
    if parsed.scheme.lower() not in allowed_schemes or not parsed.hostname:
        raise ValueError(
            f"url for protocol {protocol!r} must use one of {allowed_schemes} with a host"
        )

    streaming_cfg: dict[str, Any] = {
        "protocol": protocol,
        "url": clean_url,
    }
    if topic is not None:
        if not isinstance(topic, str) or not topic.strip():
            raise ValueError("topic must be a non-empty string")
        clean_topic = topic.strip()
        if protocol == "sensorthings" and (
            _STREAMING_ABSOLUTE_URI_SCHEME_RE.match(clean_topic) or clean_topic.startswith("//")
        ):
            raise ValueError(
                "SensorThings topic must be a relative path or query, not an absolute URL"
            )
        streaming_cfg["topic"] = clean_topic
    if entity_id_field is not None:
        if not isinstance(entity_id_field, str) or not entity_id_field.strip():
            raise ValueError("entity_id_field must be a non-empty string")
        streaming_cfg["entityIdField"] = entity_id_field.strip()
    if timestamp_field is not None:
        if not isinstance(timestamp_field, str) or not timestamp_field.strip():
            raise ValueError("timestamp_field must be a non-empty string")
        streaming_cfg["timestampField"] = timestamp_field.strip()
    if trail_max_points is not None:
        streaming_cfg["trailMaxPoints"] = _streaming_positive_int(
            trail_max_points, "trail_max_points"
        )
    if max_entities is not None:
        streaming_cfg["maxEntities"] = _streaming_positive_int(max_entities, "max_entities")
    if temporal_window_ms is not None:
        streaming_cfg["temporalWindowMs"] = _streaming_positive_number(
            temporal_window_ms, "temporal_window_ms"
        )
    if poll_interval_ms is not None:
        streaming_cfg["pollIntervalMs"] = _streaming_positive_number(
            poll_interval_ms, "poll_interval_ms"
        )
    if geofences is not None:
        coerced_fences = _coerce_streaming_geofences(geofences)
        if coerced_fences:
            streaming_cfg["geofences"] = coerced_fences

    snapshot = (
        copy.deepcopy(load_featurecollection(data))
        if data is not None
        else {"type": "FeatureCollection", "features": []}
    )
    layer = _layer_base(name.strip(), "streaming", **style)
    layer["source"] = {"type": "geojson"}
    layer["geojson"] = snapshot
    layer["streaming"] = streaming_cfg
    layer["metadata"] = {"sourceKind": "streaming", "streamingProtocol": protocol}
    return layer
