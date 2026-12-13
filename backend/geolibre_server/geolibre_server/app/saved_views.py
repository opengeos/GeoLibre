"""Server-stored saved view definitions for server-backed PostGIS layers (issue #1675).

A saved view binds a server-configured name to a PostGIS target table plus:

- a structured, validated attribute predicate compiled to parameterized SQL
  (never raw client SQL concatenation);
- an optional WGS84 spatial predicate (bounding box and/or GeoJSON clip
  polygon) compiled with PostGIS ``ST_Intersects``;
- an optional field allowlist restricting which columns can be read or written;
- an optional own-features-only mode matching ``creator_column = <caller>``
  against the authenticated caller identity, with configurable exempt roles
  (such as ``supervisor`` or ``admin``);
- optional capability restrictions (``query``, ``create``, ``update``,
  ``delete``) enforced server-side.

Definitions are loaded strictly from server-side configuration
(``GEOLIBRE_SAVED_VIEWS_FILE`` or ``GEOLIBRE_SAVED_VIEWS``). Clients receive
non-authoritative metadata summarizing the active view so the UI can report it
honestly, while modifying client-side project data cannot widen or bypass the
server predicate.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

from fastapi import HTTPException

from .caller_identity import CallerIdentity

SAVED_VIEWS_FILE_ENV = "GEOLIBRE_SAVED_VIEWS_FILE"
SAVED_VIEWS_JSON_ENV = "GEOLIBRE_SAVED_VIEWS"
POSTGIS_REQUIRE_VIEW_ENV = "GEOLIBRE_POSTGIS_REQUIRE_VIEW"
MSSQL_REQUIRE_VIEW_ENV = "GEOLIBRE_MSSQL_REQUIRE_VIEW"
ROW_HASH_SECRET_ENV = "GEOLIBRE_ROW_HASH_SECRET"

VIEW_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

_MAX_PREDICATE_DEPTH = 8
_MAX_PREDICATE_NODES = 64
_MAX_IN_LIST_ITEMS = 1000
# SQL Server enforces a hard limit of 2,100 parameters per statement. Cap
# compiled T-SQL view predicates below that so reads (TOP + bbox) and batched
# write verifications/deletes always stay within budget.
MSSQL_MAX_STATEMENT_PARAMS = 2000
MSSQL_MAX_PREDICATE_PARAMS = 1900
_MAX_GEOMETRY_POSITIONS = 100_000
_MAX_FILE_CACHE_ENTRIES = 8

_LOGICAL_OPS = frozenset({"and", "or", "not"})
_EQUALITY_OPS = frozenset({"eq", "neq"})
_ORDERING_OPS = frozenset({"gt", "gte", "lt", "lte"})
_LIST_OPS = frozenset({"in", "not_in"})
_PATTERN_OPS = frozenset({"like", "ilike"})
_NULL_OPS = frozenset({"is_null", "is_not_null"})
_ALL_PREDICATE_OPS = (
    _LOGICAL_OPS | _EQUALITY_OPS | _ORDERING_OPS | _LIST_OPS | _PATTERN_OPS | _NULL_OPS
)
_ALLOWED_CAPABILITY_KEYS = frozenset({"query", "create", "update", "delete"})
_ALLOWED_VIEW_KEYS = frozenset(
    {
        "name",
        "label",
        "description",
        "schema_name",
        "table",
        "geometry_column",
        "where",
        "spatial_filter",
        "fields",
        "own_features_only",
        "creator_column",
        "exempt_roles",
        "allowed_roles",
        "allowed_users",
        "capabilities",
    }
)
_ALLOWED_TOP_LEVEL_KEYS = frozenset({"views", "require_view", "require_view_for_tables"})
_ALLOWED_SPATIAL_KEYS = frozenset({"bbox", "geometry"})


@dataclass(frozen=True)
class SpatialFilter:
    """Validated WGS84 spatial filter attached to a saved view."""

    bbox: Optional[tuple[float, float, float, float]] = None
    geometry: Optional[dict[str, Any]] = None


@dataclass(frozen=True)
class SavedViewDefinition:
    """Immutable, validated server-side view definition."""

    name: str
    label: str
    description: Optional[str]
    schema_name: str
    table: str
    geometry_column: Optional[str]
    where: Optional[dict[str, Any]]
    spatial_filter: Optional[SpatialFilter]
    fields: Optional[tuple[str, ...]]
    own_features_only: bool
    creator_column: str
    exempt_roles: frozenset[str]
    capabilities: Optional[dict[str, bool]]
    allowed_roles: Optional[frozenset[str]] = None
    allowed_users: Optional[frozenset[str]] = None


@dataclass(frozen=True)
class SavedViewStore:
    """Parsed saved-view registry and enforcement policy."""

    views: dict[str, SavedViewDefinition]
    require_view: bool
    require_view_for_tables: frozenset[str]

    @property
    def effective_require_view(self) -> bool:
        """Return True when global view enforcement is active via config or env."""
        return self.effective_require_view_for(POSTGIS_REQUIRE_VIEW_ENV)

    def effective_require_view_for(self, env_var: str = POSTGIS_REQUIRE_VIEW_ENV) -> bool:
        """Return True when global view enforcement is active for *env_var*.

        ``require_view`` in the JSON store preserves its historical PostGIS-only
        scope so existing PostGIS-only configs do not unexpectedly block SQL Server
        layers unless ``GEOLIBRE_MSSQL_REQUIRE_VIEW=1`` (or ``require_view_for_tables``)
        explicitly opts SQL Server in.
        """
        if env_var == POSTGIS_REQUIRE_VIEW_ENV:
            return self.require_view or _env_flag(env_var)
        return _env_flag(env_var)

    def requires_view_for(
        self,
        schema_name: str,
        table: str,
        *,
        require_view_env: str = POSTGIS_REQUIRE_VIEW_ENV,
    ) -> bool:
        """Return True when direct unfiltered access to *schema_name.table* is disallowed."""
        if self.effective_require_view_for(require_view_env):
            return True
        return f"{schema_name}.{table}" in self.require_view_for_tables


@dataclass(frozen=True)
class CompiledViewPredicate:
    """Compiled parameterized SQL predicate and metadata for one request."""

    clause: Any
    params: tuple[Any, ...]
    is_exempt: bool
    allowed_fields: Optional[frozenset[str]]
    filter_summary: str


# Bounded file-mtime cache and inline-JSON cache so repeated requests do not
# re-parse configuration unless the file path/mtime or inline JSON changes.
_FILE_CACHE: dict[str, tuple[int, int, SavedViewStore]] = {}
_INLINE_CACHE: Optional[tuple[str, SavedViewStore]] = None
_EPHEMERAL_ROW_HASH_KEY = secrets.token_bytes(32)


def _row_hash_key() -> bytes:
    configured = os.environ.get(ROW_HASH_SECRET_ENV, "").strip()
    if configured:
        return hashlib.sha256(
            b"geolibre-saved-view-row-hash:" + configured.encode("utf-8")
        ).digest()
    return _EPHEMERAL_ROW_HASH_KEY


def keyed_row_state_hash(geometry: Any, properties: dict[str, Any], *, view_name: str) -> str:
    """Compute a server-keyed HMAC-SHA256 token for full-row conflict detection.

    Used when a saved view hides columns so low-entropy hidden values cannot be
    recovered by brute-forcing an unkeyed SHA-256 digest offline.
    """
    canonical = json.dumps(
        {"view": view_name, "geometry": geometry, "properties": properties},
        sort_keys=True,
        separators=(",", ":"),
    )
    digest = hmac.new(_row_hash_key(), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"sv1:{digest}"


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in {"1", "true", "yes"}


def _config_error(message: str) -> HTTPException:
    return HTTPException(status_code=500, detail=f"Saved views configuration is invalid: {message}")


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _is_scalar_value(value: Any) -> bool:
    if isinstance(value, (str, bool)):
        return True
    return _is_finite_number(value)


def _validate_wgs84_position(pos: Any, context: str) -> None:
    if not isinstance(pos, (list, tuple)) or len(pos) < 2:
        raise _config_error(f"{context} must be a [lon, lat] coordinate pair")
    lon, lat = pos[0], pos[1]
    if not _is_finite_number(lon) or not _is_finite_number(lat):
        raise _config_error(f"{context} coordinates must be finite numbers")
    if not (-180.0 <= float(lon) <= 180.0) or not (-90.0 <= float(lat) <= 90.0):
        raise _config_error(f"{context} coordinates must be within WGS84 bounds")


def _validate_ring(ring: Any, context: str, counter: list[int]) -> None:
    if not isinstance(ring, list) or len(ring) < 4:
        raise _config_error(f"{context} must be a linear ring with at least 4 positions")
    counter[0] += len(ring)
    if counter[0] > _MAX_GEOMETRY_POSITIONS:
        raise _config_error(f"{context} exceeds the maximum vertex limit")
    for pos in ring:
        _validate_wgs84_position(pos, context)
    if ring[0][:2] != ring[-1][:2]:
        raise _config_error(f"{context} linear ring must be closed (first position == last)")


def _validate_spatial_filter(raw: Any, view_name: str) -> SpatialFilter:
    if not isinstance(raw, dict):
        raise _config_error(f"view '{view_name}' spatial_filter must be an object")
    unknown = set(raw) - _ALLOWED_SPATIAL_KEYS
    if unknown:
        keys = ", ".join(sorted(unknown))
        raise _config_error(f"view '{view_name}' spatial_filter has unsupported key(s): {keys}")
    if not raw:
        raise _config_error(
            f"view '{view_name}' spatial_filter must specify 'bbox' and/or 'geometry'"
        )

    bbox_tuple: Optional[tuple[float, float, float, float]] = None
    if "bbox" in raw and raw["bbox"] is not None:
        raw_bbox = raw["bbox"]
        if not isinstance(raw_bbox, list) or len(raw_bbox) != 4:
            raise _config_error(
                f"view '{view_name}' spatial_filter.bbox must contain 4 numbers: "
                "[min_x, min_y, max_x, max_y]"
            )
        if not all(_is_finite_number(v) for v in raw_bbox):
            raise _config_error(
                f"view '{view_name}' spatial_filter.bbox values must be finite numbers"
            )
        min_x, min_y, max_x, max_y = (float(v) for v in raw_bbox)
        if not (-180.0 <= min_x < max_x <= 180.0) or not (-90.0 <= min_y < max_y <= 90.0):
            raise _config_error(
                f"view '{view_name}' spatial_filter.bbox must be a valid WGS84 bounding box"
            )
        bbox_tuple = (min_x, min_y, max_x, max_y)

    geometry_obj: Optional[dict[str, Any]] = None
    if "geometry" in raw and raw["geometry"] is not None:
        raw_geom = raw["geometry"]
        if not isinstance(raw_geom, dict):
            raise _config_error(
                f"view '{view_name}' spatial_filter.geometry must be a GeoJSON object"
            )
        geom_type = raw_geom.get("type")
        coords = raw_geom.get("coordinates")
        counter = [0]
        if geom_type == "Polygon":
            if not isinstance(coords, list) or not coords:
                raise _config_error(
                    f"view '{view_name}' spatial_filter.geometry Polygon requires non-empty rings"
                )
            for ring in coords:
                _validate_ring(ring, f"view '{view_name}' Polygon", counter)
        elif geom_type == "MultiPolygon":
            if not isinstance(coords, list) or not coords:
                raise _config_error(
                    f"view '{view_name}' spatial_filter.geometry MultiPolygon requires "
                    "non-empty polygons"
                )
            for polygon in coords:
                if not isinstance(polygon, list) or not polygon:
                    raise _config_error(
                        f"view '{view_name}' spatial_filter.geometry MultiPolygon contains "
                        "an empty polygon"
                    )
                for ring in polygon:
                    _validate_ring(ring, f"view '{view_name}' MultiPolygon", counter)
        else:
            raise _config_error(
                f"view '{view_name}' spatial_filter.geometry must be a GeoJSON "
                "Polygon or MultiPolygon"
            )
        geometry_obj = {"type": geom_type, "coordinates": coords}

    if bbox_tuple is None and geometry_obj is None:
        raise _config_error(
            f"view '{view_name}' spatial_filter must specify 'bbox' and/or 'geometry'"
        )
    return SpatialFilter(bbox=bbox_tuple, geometry=geometry_obj)


def _validate_predicate_node(
    node: Any,
    view_name: str,
    *,
    depth: int,
    node_count: list[int],
) -> dict[str, Any]:
    if depth > _MAX_PREDICATE_DEPTH:
        raise _config_error(
            f"view '{view_name}' where predicate exceeds maximum nesting depth "
            f"({_MAX_PREDICATE_DEPTH})"
        )
    node_count[0] += 1
    if node_count[0] > _MAX_PREDICATE_NODES:
        raise _config_error(
            f"view '{view_name}' where predicate exceeds maximum node count "
            f"({_MAX_PREDICATE_NODES})"
        )
    if not isinstance(node, dict):
        raise _config_error(f"view '{view_name}' where predicate node must be an object")

    op = node.get("op")
    if not isinstance(op, str) or op not in _ALL_PREDICATE_OPS:
        raise _config_error(f"view '{view_name}' where predicate has unsupported operator: {op!r}")

    if op in ("and", "or"):
        unknown = set(node) - {"op", "conditions"}
        if unknown:
            keys = ", ".join(sorted(unknown))
            raise _config_error(f"view '{view_name}' '{op}' node has unexpected key(s): {keys}")
        raw_conditions = node.get("conditions")
        if not isinstance(raw_conditions, list) or not raw_conditions:
            raise _config_error(
                f"view '{view_name}' '{op}' node requires a non-empty 'conditions' list"
            )
        return {
            "op": op,
            "conditions": [
                _validate_predicate_node(child, view_name, depth=depth + 1, node_count=node_count)
                for child in raw_conditions
            ],
        }

    if op == "not":
        unknown = set(node) - {"op", "condition"}
        if unknown:
            keys = ", ".join(sorted(unknown))
            raise _config_error(f"view '{view_name}' 'not' node has unexpected key(s): {keys}")
        return {
            "op": "not",
            "condition": _validate_predicate_node(
                node.get("condition"), view_name, depth=depth + 1, node_count=node_count
            ),
        }

    # Leaf comparison node
    field = node.get("field")
    if not isinstance(field, str) or not field.strip():
        raise _config_error(
            f"view '{view_name}' predicate leaf requires a non-empty string 'field'"
        )
    field_name = field.strip()

    if op in _NULL_OPS:
        unknown = set(node) - {"op", "field", "value"}
        if unknown:
            keys = ", ".join(sorted(unknown))
            raise _config_error(f"view '{view_name}' '{op}' node has unexpected key(s): {keys}")
        if node.get("value") is not None:
            raise _config_error(f"view '{view_name}' '{op}' node must not supply a 'value'")
        return {"op": op, "field": field_name}

    unknown = set(node) - {"op", "field", "value"}
    if unknown:
        keys = ", ".join(sorted(unknown))
        raise _config_error(f"view '{view_name}' '{op}' node has unexpected key(s): {keys}")
    if "value" not in node:
        raise _config_error(f"view '{view_name}' '{op}' node requires a 'value'")
    value = node["value"]

    if op in _EQUALITY_OPS:
        if not _is_scalar_value(value):
            raise _config_error(
                f"view '{view_name}' '{op}' on '{field_name}' requires a non-null scalar value"
            )
        return {"op": op, "field": field_name, "value": value}

    if op in _ORDERING_OPS:
        if isinstance(value, bool) or not (isinstance(value, str) or _is_finite_number(value)):
            raise _config_error(
                f"view '{view_name}' '{op}' on '{field_name}' requires a finite number or "
                "string value"
            )
        return {"op": op, "field": field_name, "value": value}

    if op in _PATTERN_OPS:
        if not isinstance(value, str):
            raise _config_error(
                f"view '{view_name}' '{op}' on '{field_name}' requires a string pattern"
            )
        return {"op": op, "field": field_name, "value": value}

    # in / not_in
    if not isinstance(value, list) or not value or len(value) > _MAX_IN_LIST_ITEMS:
        raise _config_error(
            f"view '{view_name}' '{op}' on '{field_name}' requires a non-empty list of "
            f"1..{_MAX_IN_LIST_ITEMS} scalars"
        )
    if not all(_is_scalar_value(item) for item in value):
        raise _config_error(
            f"view '{view_name}' '{op}' on '{field_name}' values must all be non-null scalars"
        )
    return {"op": op, "field": field_name, "value": list(value)}


def _parse_view_definition(raw: Any) -> SavedViewDefinition:
    if not isinstance(raw, dict):
        raise _config_error("each saved view entry must be an object")
    unknown = set(raw) - _ALLOWED_VIEW_KEYS
    if unknown:
        raise _config_error(f"saved view has unsupported key(s): {', '.join(sorted(unknown))}")

    raw_name = raw.get("name")
    if not isinstance(raw_name, str) or not VIEW_NAME_RE.fullmatch(raw_name.strip()):
        raise _config_error(f"view name {raw_name!r} must match {VIEW_NAME_RE.pattern}")
    name = raw_name.strip()

    raw_label = raw.get("label")
    if raw_label is None:
        label = name
    elif isinstance(raw_label, str) and raw_label.strip() and len(raw_label.strip()) <= 128:
        label = raw_label.strip()
    else:
        raise _config_error(f"view '{name}' label must be a non-empty string (<= 128 chars)")

    raw_description = raw.get("description")
    if raw_description is None:
        description = None
    elif isinstance(raw_description, str) and len(raw_description.strip()) <= 512:
        description = raw_description.strip() or None
    else:
        raise _config_error(f"view '{name}' description must be a string (<= 512 chars)")

    raw_schema = raw.get("schema_name", "public")
    if not isinstance(raw_schema, str) or not raw_schema.strip():
        raise _config_error(f"view '{name}' schema_name must be a non-empty string")
    schema_name = raw_schema.strip()

    raw_table = raw.get("table")
    if not isinstance(raw_table, str) or not raw_table.strip():
        raise _config_error(f"view '{name}' table must be a non-empty string")
    table = raw_table.strip()

    raw_geom_col = raw.get("geometry_column")
    if raw_geom_col is None:
        geometry_column = None
    elif isinstance(raw_geom_col, str) and raw_geom_col.strip():
        geometry_column = raw_geom_col.strip()
    else:
        raise _config_error(f"view '{name}' geometry_column must be a non-empty string")

    raw_where = raw.get("where")
    where = (
        _validate_predicate_node(raw_where, name, depth=1, node_count=[0])
        if raw_where is not None
        else None
    )

    raw_spatial = raw.get("spatial_filter")
    spatial_filter = (
        _validate_spatial_filter(raw_spatial, name) if raw_spatial is not None else None
    )

    raw_fields = raw.get("fields")
    fields: Optional[tuple[str, ...]] = None
    if raw_fields is not None:
        if not isinstance(raw_fields, list) or not raw_fields:
            raise _config_error(f"view '{name}' fields must be a non-empty list of column names")
        cleaned_fields: list[str] = []
        seen_fields: set[str] = set()
        for item in raw_fields:
            if not isinstance(item, str) or not item.strip():
                raise _config_error(f"view '{name}' fields entries must be non-empty strings")
            col = item.strip()
            if col not in seen_fields:
                seen_fields.add(col)
                cleaned_fields.append(col)
        fields = tuple(cleaned_fields)

    raw_own = raw.get("own_features_only", False)
    if not isinstance(raw_own, bool):
        raise _config_error(f"view '{name}' own_features_only must be a boolean")

    raw_creator = raw.get("creator_column", "created_by")
    if not isinstance(raw_creator, str) or not raw_creator.strip():
        raise _config_error(f"view '{name}' creator_column must be a non-empty string")
    creator_column = raw_creator.strip()

    raw_exempt = raw.get("exempt_roles", [])
    if not isinstance(raw_exempt, list):
        raise _config_error(f"view '{name}' exempt_roles must be a list of role names")
    exempt_set: set[str] = set()
    for role in raw_exempt:
        if not isinstance(role, str) or not role.strip():
            raise _config_error(f"view '{name}' exempt_roles entries must be non-empty strings")
        exempt_set.add(role.strip().lower())

    raw_allowed_roles = raw.get("allowed_roles")
    allowed_roles: Optional[frozenset[str]] = None
    if raw_allowed_roles is not None:
        if not isinstance(raw_allowed_roles, list) or not raw_allowed_roles:
            raise _config_error(
                f"view '{name}' allowed_roles must be a non-empty list of role names"
            )
        parsed_allowed_roles: set[str] = set()
        for role in raw_allowed_roles:
            if not isinstance(role, str) or not role.strip():
                raise _config_error(
                    f"view '{name}' allowed_roles entries must be non-empty strings"
                )
            parsed_allowed_roles.add(role.strip().lower())
        allowed_roles = frozenset(parsed_allowed_roles)

    raw_allowed_users = raw.get("allowed_users")
    allowed_users: Optional[frozenset[str]] = None
    if raw_allowed_users is not None:
        if not isinstance(raw_allowed_users, list) or not raw_allowed_users:
            raise _config_error(
                f"view '{name}' allowed_users must be a non-empty list of user names"
            )
        parsed_allowed_users: set[str] = set()
        for user in raw_allowed_users:
            if not isinstance(user, str) or not user or user != user.strip():
                raise _config_error(
                    f"view '{name}' allowed_users entries must be non-empty strings "
                    "without leading or trailing whitespace"
                )
            parsed_allowed_users.add(user)
        allowed_users = frozenset(parsed_allowed_users)

    raw_caps = raw.get("capabilities")
    capabilities: Optional[dict[str, bool]] = None
    if raw_caps is not None:
        if not isinstance(raw_caps, dict):
            raise _config_error(f"view '{name}' capabilities must be an object")
        bad_keys = set(raw_caps) - _ALLOWED_CAPABILITY_KEYS
        if bad_keys:
            raise _config_error(
                f"view '{name}' capabilities has unsupported key(s): {', '.join(sorted(bad_keys))}"
            )
        parsed_caps: dict[str, bool] = {}
        for key, value in raw_caps.items():
            if not isinstance(value, bool):
                raise _config_error(f"view '{name}' capabilities.{key} must be a boolean")
            parsed_caps[key] = value
        capabilities = parsed_caps or None

    return SavedViewDefinition(
        name=name,
        label=label,
        description=description,
        schema_name=schema_name,
        table=table,
        geometry_column=geometry_column,
        where=where,
        spatial_filter=spatial_filter,
        fields=fields,
        own_features_only=raw_own,
        creator_column=creator_column,
        exempt_roles=frozenset(exempt_set),
        capabilities=capabilities,
        allowed_roles=allowed_roles,
        allowed_users=allowed_users,
    )


def parse_saved_view_store(raw: Any) -> SavedViewStore:
    """Validate and construct a :class:`SavedViewStore` from decoded JSON data."""
    if not isinstance(raw, dict):
        raise _config_error("root value must be a JSON object")
    unknown = set(raw) - _ALLOWED_TOP_LEVEL_KEYS
    if unknown:
        raise _config_error(f"unsupported top-level key(s): {', '.join(sorted(unknown))}")

    require_view = raw.get("require_view", False)
    if not isinstance(require_view, bool):
        raise _config_error("'require_view' must be a boolean")

    raw_req_tables = raw.get("require_view_for_tables", [])
    if not isinstance(raw_req_tables, list):
        raise _config_error("'require_view_for_tables' must be a list of 'schema.table' strings")
    req_tables: set[str] = set()
    for entry in raw_req_tables:
        if not isinstance(entry, str) or "." not in entry.strip():
            raise _config_error("'require_view_for_tables' entries must use 'schema.table' format")
        schema_part, table_part = entry.strip().split(".", 1)
        if not schema_part.strip() or not table_part.strip():
            raise _config_error(
                "'require_view_for_tables' entries must use non-empty 'schema.table' format"
            )
        req_tables.add(f"{schema_part.strip()}.{table_part.strip()}")

    raw_views = raw.get("views", [])
    if not isinstance(raw_views, list):
        raise _config_error("'views' must be a list")

    views: dict[str, SavedViewDefinition] = {}
    for item in raw_views:
        view = _parse_view_definition(item)
        if view.name in views:
            raise _config_error(f"duplicate saved view name '{view.name}'")
        views[view.name] = view

    return SavedViewStore(
        views=views,
        require_view=require_view,
        require_view_for_tables=frozenset(req_tables),
    )


def load_saved_view_store() -> SavedViewStore:
    """Load the server-configured saved view store from environment variables.

    Reads ``GEOLIBRE_SAVED_VIEWS_FILE`` or ``GEOLIBRE_SAVED_VIEWS``. Setting
    both fails closed with HTTP 500 to prevent ambiguous overrides. When
    neither is configured, returns an empty store (which still honors
    ``GEOLIBRE_POSTGIS_REQUIRE_VIEW``).
    """
    global _INLINE_CACHE
    file_path_raw = os.environ.get(SAVED_VIEWS_FILE_ENV, "").strip()
    inline_json_raw = os.environ.get(SAVED_VIEWS_JSON_ENV, "").strip()
    if file_path_raw and inline_json_raw:
        raise _config_error(f"cannot set both {SAVED_VIEWS_FILE_ENV} and {SAVED_VIEWS_JSON_ENV}")

    if file_path_raw:
        resolved = Path(file_path_raw).expanduser().resolve()
        try:
            stat = resolved.stat()
        except OSError as exc:
            raise _config_error(
                f"could not read {SAVED_VIEWS_FILE_ENV}: {exc.strerror or exc}"
            ) from exc
        cache_key = str(resolved)
        cached = _FILE_CACHE.get(cache_key)
        if cached is not None and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
            return cached[2]
        try:
            decoded = json.loads(resolved.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise _config_error(f"could not parse {SAVED_VIEWS_FILE_ENV} as JSON") from exc
        store = parse_saved_view_store(decoded)
        if len(_FILE_CACHE) >= _MAX_FILE_CACHE_ENTRIES and cache_key not in _FILE_CACHE:
            _FILE_CACHE.pop(next(iter(_FILE_CACHE)))
        _FILE_CACHE[cache_key] = (stat.st_mtime_ns, stat.st_size, store)
        return store

    if inline_json_raw:
        if _INLINE_CACHE is not None and _INLINE_CACHE[0] == inline_json_raw:
            return _INLINE_CACHE[1]
        try:
            decoded = json.loads(inline_json_raw)
        except Exception as exc:  # noqa: BLE001
            raise _config_error(f"could not parse {SAVED_VIEWS_JSON_ENV} as JSON") from exc
        store = parse_saved_view_store(decoded)
        _INLINE_CACHE = (inline_json_raw, store)
        return store

    return SavedViewStore(views={}, require_view=False, require_view_for_tables=frozenset())


def clear_saved_view_cache() -> None:
    """Clear the file-mtime and inline-JSON caches (intended for tests)."""
    global _INLINE_CACHE
    _FILE_CACHE.clear()
    _INLINE_CACHE = None


def is_caller_authorized_for_view(
    view: SavedViewDefinition,
    caller: Optional[CallerIdentity],
) -> bool:
    """Return True when *caller* is permitted to access *view*.

    Views without ``allowed_roles`` or ``allowed_users`` remain open to any
    caller who can reach the endpoint; views that specify either restriction
    require an authenticated caller matching at least one configured user or
    role.
    """
    if view.allowed_roles is None and view.allowed_users is None:
        return True
    if caller is None:
        return False
    if view.allowed_users is not None and caller.user in view.allowed_users:
        return True
    if view.allowed_roles is not None and caller.has_any_role(view.allowed_roles):
        return True
    return False


def require_caller_authorized_for_view(
    view: SavedViewDefinition,
    caller: Optional[CallerIdentity],
) -> None:
    """Raise HTTP 401/403 when *caller* is not authorized to use *view*."""
    if is_caller_authorized_for_view(view, caller):
        return
    if caller is None:
        raise HTTPException(
            status_code=401,
            detail=f"Authentication is required to access saved view '{view.name}'.",
        )
    raise HTTPException(
        status_code=403,
        detail=f"Caller is not authorized to access saved view '{view.name}'.",
    )


def resolve_saved_view(
    view_name: Optional[str],
    *,
    schema_name: str,
    table: str,
    geometry_column: Optional[str] = None,
    caller: Optional[CallerIdentity] = None,
    require_view_env: str = POSTGIS_REQUIRE_VIEW_ENV,
) -> Optional[SavedViewDefinition]:
    """Resolve and validate the active saved view for a database request.

    Enforces ``require_view`` / ``require_view_for_tables`` when *view_name* is
    omitted, and verifies that a named view exists, authorizes *caller* against
    ``allowed_roles`` / ``allowed_users``, and targets the requested schema,
    table, and geometry column.
    """
    store = load_saved_view_store()
    cleaned_name = view_name.strip() if isinstance(view_name, str) else ""

    if not cleaned_name:
        if store.requires_view_for(schema_name, table, require_view_env=require_view_env):
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Direct unfiltered access to {schema_name}.{table} is disabled; "
                    "a server-configured saved view is required."
                ),
            )
        return None

    if not VIEW_NAME_RE.fullmatch(cleaned_name):
        raise HTTPException(status_code=400, detail=f"Invalid saved view name: {cleaned_name!r}")

    view = store.views.get(cleaned_name)
    if view is None:
        raise HTTPException(status_code=404, detail=f"Saved view not found: {cleaned_name}")

    require_caller_authorized_for_view(view, caller)

    if view.schema_name != schema_name or view.table != table:
        raise HTTPException(
            status_code=403,
            detail=(
                f"Saved view '{view.name}' is scoped to {view.schema_name}.{view.table}, "
                f"not {schema_name}.{table}."
            ),
        )
    if (
        view.geometry_column is not None
        and geometry_column is not None
        and geometry_column != view.geometry_column
    ):
        raise HTTPException(
            status_code=403,
            detail=(
                f"Saved view '{view.name}' is scoped to geometry column "
                f"'{view.geometry_column}', not '{geometry_column}'."
            ),
        )
    return view


def resolve_effective_capabilities(
    view_caps: Optional[dict[str, bool]],
    request_caps: Optional[dict[str, bool]],
) -> Optional[dict[str, bool]]:
    """Intersect server view capabilities with client-supplied capabilities.

    Server-side restrictions always win: a client cannot widen a capability
    that the saved view sets to ``False``.
    """
    if not view_caps and not request_caps:
        return None
    merged: dict[str, bool] = {}
    for key in _ALLOWED_CAPABILITY_KEYS:
        view_val = view_caps.get(key) if view_caps else None
        req_val = request_caps.get(key) if request_caps else None
        if view_val is False:
            merged[key] = False
        elif req_val is not None:
            merged[key] = req_val
        elif view_val is not None:
            merged[key] = view_val
    return merged or None


def _format_literal(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        escaped = value.replace("'", "''")
        return f"'{escaped}'"
    return str(value)


def format_predicate_summary(node: dict[str, Any]) -> str:
    """Format a validated predicate AST into a deterministic human-readable string."""
    op = node["op"]
    if op in ("and", "or"):
        joiner = " AND " if op == "and" else " OR "
        parts = []
        for child in node["conditions"]:
            rendered = format_predicate_summary(child)
            if child["op"] in ("and", "or") and child["op"] != op:
                rendered = f"({rendered})"
            parts.append(rendered)
        return joiner.join(parts)
    if op == "not":
        inner = format_predicate_summary(node["condition"])
        return f"NOT ({inner})"

    field = node["field"]
    if op == "is_null":
        return f"{field} IS NULL"
    if op == "is_not_null":
        return f"{field} IS NOT NULL"
    if op in ("in", "not_in"):
        sql_op = "IN" if op == "in" else "NOT IN"
        items = ", ".join(_format_literal(v) for v in node["value"])
        return f"{field} {sql_op} ({items})"
    symbol_map = {
        "eq": "=",
        "neq": "!=",
        "gt": ">",
        "gte": ">=",
        "lt": "<",
        "lte": "<=",
        "like": "LIKE",
        "ilike": "ILIKE",
    }
    return f"{field} {symbol_map[op]} {_format_literal(node['value'])}"


def build_view_filter_summary(
    view: SavedViewDefinition,
    *,
    is_exempt: bool = False,
) -> str:
    """Build a human-readable summary of all predicates enforced by *view*."""
    other_parts: list[str] = []
    if view.spatial_filter is not None:
        if view.spatial_filter.bbox is not None:
            min_x, min_y, max_x, max_y = view.spatial_filter.bbox
            other_parts.append(f"intersects bbox [{min_x:g}, {min_y:g}, {max_x:g}, {max_y:g}]")
        if view.spatial_filter.geometry is not None:
            geom_type = view.spatial_filter.geometry["type"]
            other_parts.append(f"intersects clip {geom_type.lower()}")
    if view.own_features_only:
        if is_exempt:
            other_parts.append(f"own features ({view.creator_column}, exempt by role)")
        else:
            other_parts.append(f"own features only ({view.creator_column} = current user)")

    parts: list[str] = []
    if view.where is not None:
        where_text = format_predicate_summary(view.where)
        if view.where.get("op") == "or" and other_parts:
            where_text = f"({where_text})"
        parts.append(where_text)
    parts.extend(other_parts)
    if not parts:
        return "All rows (field or capability view)"
    return " AND ".join(parts)


def serialize_view_summary(
    view: SavedViewDefinition,
    *,
    is_exempt: bool = False,
    capabilities_override: Optional[dict[str, bool]] = None,
) -> dict[str, Any]:
    """Serialize non-authoritative view metadata for client display."""
    effective_caps = (
        dict(capabilities_override)
        if capabilities_override is not None
        else (dict(view.capabilities) if view.capabilities else None)
    )
    return {
        "name": view.name,
        "label": view.label,
        "description": view.description,
        "schema_name": view.schema_name,
        "table": view.table,
        "geometry_column": view.geometry_column,
        "filter_summary": build_view_filter_summary(view, is_exempt=is_exempt),
        "has_attribute_filter": view.where is not None,
        "has_spatial_filter": view.spatial_filter is not None,
        "own_features_only": view.own_features_only,
        "own_features_exempt": is_exempt,
        "creator_column": view.creator_column if view.own_features_only else None,
        "fields": list(view.fields) if view.fields is not None else None,
        "capabilities": effective_caps,
        "enforced_server_side": True,
    }


def _collect_predicate_fields(node: dict[str, Any], out: set[str]) -> None:
    op = node["op"]
    if op in ("and", "or"):
        for child in node["conditions"]:
            _collect_predicate_fields(child, out)
    elif op == "not":
        _collect_predicate_fields(node["condition"], out)
    else:
        out.add(node["field"])


def _compile_predicate_sql(
    sql: Any,
    node: dict[str, Any],
    params: list[Any],
) -> Any:
    op = node["op"]
    if op in ("and", "or"):
        joiner = sql.SQL(" AND ") if op == "and" else sql.SQL(" OR ")
        compiled = [_compile_predicate_sql(sql, child, params) for child in node["conditions"]]
        return sql.SQL("(") + joiner.join(compiled) + sql.SQL(")")
    if op == "not":
        inner = _compile_predicate_sql(sql, node["condition"], params)
        return sql.SQL("(NOT ") + inner + sql.SQL(")")

    col = sql.Identifier(node["field"])
    if op == "is_null":
        return sql.SQL("({col} IS NULL)").format(col=col)
    if op == "is_not_null":
        return sql.SQL("({col} IS NOT NULL)").format(col=col)
    if op in ("in", "not_in"):
        values = node["value"]
        placeholders = sql.SQL(", ").join(sql.SQL("%s") for _ in values)
        params.extend(values)
        sql_op = sql.SQL("IN") if op == "in" else sql.SQL("NOT IN")
        return sql.SQL("({col} {op} ({placeholders}))").format(
            col=col, op=sql_op, placeholders=placeholders
        )

    op_sql_map = {
        "eq": "=",
        "neq": "<>",
        "gt": ">",
        "gte": ">=",
        "lt": "<",
        "lte": "<=",
        "like": "LIKE",
        "ilike": "ILIKE",
    }
    params.append(node["value"])
    return sql.SQL("({col} " + op_sql_map[op] + " %s)").format(col=col)


def _spatial_envelope_expr(sql: Any, srid: int) -> Any:
    if srid not in (0, 4326):
        return sql.SQL("ST_Transform(ST_MakeEnvelope(%s, %s, %s, %s, 4326), {srid})").format(
            srid=sql.Literal(srid)
        )
    return sql.SQL("ST_SetSRID(ST_MakeEnvelope(%s, %s, %s, %s, 4326), {srid})").format(
        srid=sql.Literal(srid)
    )


def _spatial_geometry_expr(sql: Any, srid: int) -> Any:
    if srid not in (0, 4326):
        return sql.SQL("ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), {srid})").format(
            srid=sql.Literal(srid)
        )
    return sql.SQL("ST_SetSRID(ST_GeomFromGeoJSON(%s), {srid})").format(srid=sql.Literal(srid))


def compile_view_predicate(
    sql: Any,
    view: SavedViewDefinition,
    table_info: dict[str, Any],
    caller: Optional[CallerIdentity],
) -> CompiledViewPredicate:
    """Validate *view* against *table_info* and compile parameterized SQL predicates.

    Raises:
        HTTPException:
            - 401 when ``own_features_only`` is active without an authenticated caller.
            - 500 when the view references a column absent from the target table.
    """
    available_columns = set(table_info["columns"])
    table_label = f"{view.schema_name}.{view.table}"

    if view.where is not None:
        referenced: set[str] = set()
        _collect_predicate_fields(view.where, referenced)
        missing = sorted(referenced - available_columns)
        if missing:
            raise _config_error(
                f"view '{view.name}' references unknown column(s) on {table_label}: "
                + ", ".join(missing)
            )

    allowed_fields: Optional[frozenset[str]] = None
    if view.fields is not None:
        missing_fields = sorted(set(view.fields) - available_columns)
        if missing_fields:
            raise _config_error(
                f"view '{view.name}' field allowlist references unknown column(s) on "
                f"{table_label}: " + ", ".join(missing_fields)
            )
        allowed_fields = frozenset(view.fields)

    is_exempt = False
    if view.own_features_only:
        if view.creator_column not in available_columns:
            raise _config_error(
                f"view '{view.name}' creator_column '{view.creator_column}' does not exist on "
                f"{table_label}"
            )
        if caller is None:
            raise HTTPException(
                status_code=401,
                detail=(
                    f"Authentication is required to access own-features-only saved view "
                    f"'{view.name}'."
                ),
            )
        is_exempt = caller.has_any_role(view.exempt_roles)

    clauses: list[Any] = []
    params: list[Any] = []
    geom = sql.Identifier(table_info["geometry_column"])
    srid = int(table_info["srid"])

    if view.where is not None:
        clauses.append(_compile_predicate_sql(sql, view.where, params))

    if view.spatial_filter is not None:
        if view.spatial_filter.bbox is not None:
            clauses.append(
                sql.SQL("ST_Intersects({geom}, {env})").format(
                    geom=geom, env=_spatial_envelope_expr(sql, srid)
                )
            )
            params.extend(view.spatial_filter.bbox)
        if view.spatial_filter.geometry is not None:
            clauses.append(
                sql.SQL("ST_Intersects({geom}, {clip})").format(
                    geom=geom, clip=_spatial_geometry_expr(sql, srid)
                )
            )
            params.append(json.dumps(view.spatial_filter.geometry, separators=(",", ":")))

    if view.own_features_only and not is_exempt:
        assert caller is not None  # checked above
        clauses.append(sql.SQL("({col} = %s)").format(col=sql.Identifier(view.creator_column)))
        params.append(caller.user)

    combined = sql.SQL(" AND ").join(clauses) if clauses else None
    summary = build_view_filter_summary(view, is_exempt=is_exempt)
    return CompiledViewPredicate(
        clause=combined,
        params=tuple(params),
        is_exempt=is_exempt,
        allowed_fields=allowed_fields,
        filter_summary=summary,
    )


def validate_features_against_view(
    features: list[dict],
    *,
    view: SavedViewDefinition,
    compiled_view: CompiledViewPredicate,
    table_columns: set[str],
    primary_key: str,
    caller: Any,
) -> None:
    """Reject submitted features that tamper with disallowed fields or creator ownership."""
    for feature in features:
        props = feature.get("properties") or {}
        if not isinstance(props, dict):
            continue
        if view.own_features_only and not compiled_view.is_exempt:
            assert caller is not None
            if view.creator_column in props and props[view.creator_column] != caller.user:
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"Cannot set or modify creator column '{view.creator_column}' in "
                        f"own-features-only saved view '{view.name}'."
                    ),
                )
        if compiled_view.allowed_fields is not None:
            for key in props:
                if (
                    key in table_columns
                    and key != primary_key
                    and key not in compiled_view.allowed_fields
                ):
                    if (
                        view.own_features_only
                        and not compiled_view.is_exempt
                        and caller is not None
                        and key == view.creator_column
                        and props[key] == caller.user
                    ):
                        continue
                    raise HTTPException(
                        status_code=403,
                        detail=(f"Field '{key}' is not writable through saved view '{view.name}'."),
                    )


# ---------------------------------------------------------------------------
# T-SQL (SQL Server / Azure SQL) predicate compilation
# ---------------------------------------------------------------------------


def _quote_tsql_ident(name: str) -> str:
    return "[" + name.replace("]", "]]") + "]"


def _compile_tsql_predicate(node: dict[str, Any], params: list[Any]) -> str:
    """Compile a validated predicate AST into parameterized T-SQL with ``?`` bindings."""
    op = node["op"]
    if op in ("and", "or"):
        joiner = " AND " if op == "and" else " OR "
        compiled = [_compile_tsql_predicate(child, params) for child in node["conditions"]]
        return "(" + joiner.join(compiled) + ")"
    if op == "not":
        inner = _compile_tsql_predicate(node["condition"], params)
        return f"(NOT {inner})"

    col = _quote_tsql_ident(node["field"])
    if op == "is_null":
        return f"({col} IS NULL)"
    if op == "is_not_null":
        return f"({col} IS NOT NULL)"
    if op in ("in", "not_in"):
        values = node["value"]
        placeholders = ", ".join("?" for _ in values)
        params.extend(values)
        sql_op = "IN" if op == "in" else "NOT IN"
        return f"({col} {sql_op} ({placeholders}))"
    if op == "ilike":
        params.append(node["value"])
        return f"(LOWER({col}) LIKE LOWER(?))"

    op_sql_map = {
        "eq": "=",
        "neq": "<>",
        "gt": ">",
        "gte": ">=",
        "lt": "<",
        "lte": "<=",
        "like": "LIKE",
    }
    params.append(node["value"])
    return f"({col} {op_sql_map[op]} ?)"


def _ring_signed_area(ring: list[tuple[float, float]]) -> float:
    area = 0.0
    for idx in range(len(ring) - 1):
        x1, y1 = ring[idx]
        x2, y2 = ring[idx + 1]
        area += (x1 * y2) - (x2 * y1)
    return 0.5 * area


def _orient_ring(ring: list[tuple[float, float]], *, ccw: bool) -> list[tuple[float, float]]:
    area = _ring_signed_area(ring)
    if ccw and area < 0:
        return list(reversed(ring))
    if not ccw and area > 0:
        return list(reversed(ring))
    return ring


def _format_wkt_ring(
    raw_ring: list[list[float]],
    *,
    orient_for_geography: bool,
    is_exterior: bool,
    transform_point: Optional[Callable[[float, float], tuple[float, float]]] = None,
) -> str:
    points = [(float(pos[0]), float(pos[1])) for pos in raw_ring]
    if transform_point is not None:
        points = [transform_point(x, y) for x, y in points]
    if orient_for_geography:
        points = _orient_ring(points, ccw=is_exterior)
    return "(" + ", ".join(f"{x} {y}" for x, y in points) + ")"


def geojson_filter_to_wkt(
    geometry: dict[str, Any],
    *,
    column_type: str = "geometry",
    transform_point: Optional[Callable[[float, float], tuple[float, float]]] = None,
) -> str:
    """Serialize a validated GeoJSON Polygon or MultiPolygon clip geometry to WKT."""
    orient_geog = column_type == "geography"
    geom_type = geometry["type"]
    coords = geometry["coordinates"]
    if geom_type == "Polygon":
        rings = [
            _format_wkt_ring(
                ring,
                orient_for_geography=orient_geog,
                is_exterior=(idx == 0),
                transform_point=transform_point,
            )
            for idx, ring in enumerate(coords)
        ]
        return f"POLYGON({', '.join(rings)})"
    if geom_type == "MultiPolygon":
        polys = []
        for poly in coords:
            rings = [
                _format_wkt_ring(
                    ring,
                    orient_for_geography=orient_geog,
                    is_exterior=(idx == 0),
                    transform_point=transform_point,
                )
                for idx, ring in enumerate(poly)
            ]
            polys.append(f"({', '.join(rings)})")
        return f"MULTIPOLYGON({', '.join(polys)})"
    raise _config_error(f"unsupported spatial filter geometry type: {geom_type!r}")


def _default_bbox_wkt(
    bbox: tuple[float, float, float, float],
    srid: int,
    column_type: str,
) -> tuple[str, int]:
    min_x, min_y, max_x, max_y = bbox
    if column_type == "geography" and (max_x - min_x) >= 180.0:
        # Subdivide wide longitude spans so SQL Server geography does not reject
        # an antipodal or >180-degree great-circle edge.
        steps = max(2, int(math.ceil((max_x - min_x) / 90.0)))
        xs = [min_x + (max_x - min_x) * (i / steps) for i in range(steps + 1)]
        bottom = [(x, min_y) for x in xs]
        top = [(x, max_y) for x in reversed(xs)]
        ring = [*bottom, *top, (min_x, min_y)]
    else:
        ring = [
            (min_x, min_y),
            (max_x, min_y),
            (max_x, max_y),
            (min_x, max_y),
            (min_x, min_y),
        ]
    coords = ", ".join(f"{x} {y}" for x, y in ring)
    return f"POLYGON(({coords}))", srid


def compile_tsql_view_predicate(
    view: SavedViewDefinition,
    table_info: dict[str, Any],
    caller: Optional[CallerIdentity],
    *,
    bbox_wkt_builder: Optional[
        Callable[[tuple[float, float, float, float], int, str], tuple[str, int]]
    ] = None,
    geometry_wkt_builder: Optional[Callable[[dict[str, Any], int, str], tuple[str, int]]] = None,
) -> CompiledViewPredicate:
    """Validate *view* against *table_info* and compile parameterized T-SQL predicates.

    Mirrors :func:`compile_view_predicate` for SQL Server / Azure SQL using
    bracket-quoted identifiers, ``?`` parameter placeholders, ``LOWER(col) LIKE
    LOWER(?)`` for ``ilike``, and ``[geom].STIntersects(type::STGeomFromText(?, ?)) = 1``
    for spatial filters.
    """
    available_columns = set(table_info["columns"])
    table_label = f"{view.schema_name}.{view.table}"

    if view.where is not None:
        referenced: set[str] = set()
        _collect_predicate_fields(view.where, referenced)
        missing = sorted(referenced - available_columns)
        if missing:
            raise _config_error(
                f"view '{view.name}' references unknown column(s) on {table_label}: "
                + ", ".join(missing)
            )

    allowed_fields: Optional[frozenset[str]] = None
    if view.fields is not None:
        missing_fields = sorted(set(view.fields) - available_columns)
        if missing_fields:
            raise _config_error(
                f"view '{view.name}' field allowlist references unknown column(s) on "
                f"{table_label}: " + ", ".join(missing_fields)
            )
        allowed_fields = frozenset(view.fields)

    is_exempt = False
    if view.own_features_only:
        if view.creator_column not in available_columns:
            raise _config_error(
                f"view '{view.name}' creator_column '{view.creator_column}' does not exist on "
                f"{table_label}"
            )
        if caller is None:
            raise HTTPException(
                status_code=401,
                detail=(
                    f"Authentication is required to access own-features-only saved view "
                    f"'{view.name}'."
                ),
            )
        is_exempt = caller.has_any_role(view.exempt_roles)

    clauses: list[str] = []
    params: list[Any] = []
    geom = _quote_tsql_ident(table_info["geometry_column"])
    srid = int(table_info["srid"])
    column_type = str(table_info.get("column_type", "geometry"))
    spatial_type = "geography" if column_type == "geography" else "geometry"

    if view.where is not None:
        clauses.append(_compile_tsql_predicate(view.where, params))

    if view.spatial_filter is not None:
        if view.spatial_filter.bbox is not None:
            builder = bbox_wkt_builder or _default_bbox_wkt
            envelope_wkt, envelope_srid = builder(view.spatial_filter.bbox, srid, column_type)
            clauses.append(f"({geom}.STIntersects({spatial_type}::STGeomFromText(?, ?)) = 1)")
            params.extend((envelope_wkt, envelope_srid))
        if view.spatial_filter.geometry is not None:
            if geometry_wkt_builder is not None:
                clip_wkt, clip_srid = geometry_wkt_builder(
                    view.spatial_filter.geometry, srid, column_type
                )
            else:
                clip_wkt, clip_srid = (
                    geojson_filter_to_wkt(view.spatial_filter.geometry, column_type=column_type),
                    srid,
                )
            clauses.append(f"({geom}.STIntersects({spatial_type}::STGeomFromText(?, ?)) = 1)")
            params.extend((clip_wkt, clip_srid))

    if view.own_features_only and not is_exempt:
        assert caller is not None
        creator_col = _quote_tsql_ident(view.creator_column)
        # Compare as UTF-16 VARBINARY so ownership matching is always exact
        # (case-sensitive and trailing-space-sensitive) regardless of SQL Server
        # database/column collation.
        clauses.append(
            f"(CAST(CAST({creator_col} AS NVARCHAR(MAX)) AS VARBINARY(MAX)) "
            "= CAST(CAST(? AS NVARCHAR(MAX)) AS VARBINARY(MAX)))"
        )
        params.append(caller.user)

    if len(params) > MSSQL_MAX_PREDICATE_PARAMS:
        raise _config_error(
            f"view '{view.name}' compiles to {len(params)} SQL Server parameters, "
            f"exceeding the {MSSQL_MAX_PREDICATE_PARAMS}-parameter limit"
        )

    combined = " AND ".join(clauses) if clauses else None
    summary = build_view_filter_summary(view, is_exempt=is_exempt)
    return CompiledViewPredicate(
        clause=combined,
        params=tuple(params),
        is_exempt=is_exempt,
        allowed_fields=allowed_fields,
        filter_summary=summary,
    )


def resolve_view_table_info(
    table_info_fn: Callable[[str, str, Optional[str]], dict[str, Any]],
    schema_name: str,
    table: str,
    request_geometry_column: Optional[str],
    view: Optional[SavedViewDefinition],
) -> dict[str, Any]:
    """Resolve table catalog metadata while binding spatial views to one geometry column.

    Shared by PostGIS and SQL Server routers: for spatial saved views that omit
    ``geometry_column``, the server binds the predicate to the catalog's default
    geometry column and rejects client overrides targeting another column.
    """
    if view is not None and view.spatial_filter is not None and view.geometry_column is None:
        info = table_info_fn(schema_name, table, None)
        if (
            request_geometry_column is not None
            and request_geometry_column != info["geometry_column"]
        ):
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Saved view '{view.name}' enforces its spatial filter on geometry column "
                    f"'{info['geometry_column']}', not '{request_geometry_column}'."
                ),
            )
        return info
    effective_geometry_column = (
        view.geometry_column
        if (view is not None and view.geometry_column is not None)
        else request_geometry_column
    )
    return table_info_fn(schema_name, table, effective_geometry_column)


def require_view_query_allowed(view: Optional[SavedViewDefinition]) -> None:
    """Reject reads against a saved view whose capabilities disallow querying."""
    if view is not None and view.capabilities and view.capabilities.get("query") is False:
        raise HTTPException(
            status_code=403,
            detail=f"Saved view '{view.name}' does not allow querying features.",
        )


def list_saved_views_payload(
    *,
    schema_name: Optional[str] = None,
    table: Optional[str] = None,
    caller: Optional[CallerIdentity] = None,
    require_view_env: Optional[str] = None,
) -> dict[str, Any]:
    """Build the ``GET /views`` metadata payload for PostGIS or SQL Server routers."""
    store = load_saved_view_store()
    items = []
    for view in store.views.values():
        if schema_name is not None and view.schema_name != schema_name:
            continue
        if table is not None and view.table != table:
            continue
        if not is_caller_authorized_for_view(view, caller):
            continue
        is_exempt = bool(
            view.own_features_only and caller is not None and caller.has_any_role(view.exempt_roles)
        )
        items.append(serialize_view_summary(view, is_exempt=is_exempt))
    items.sort(key=lambda entry: entry["name"])
    require_view = (
        store.effective_require_view_for(require_view_env)
        if require_view_env is not None
        else store.effective_require_view
    )
    return {
        "views": items,
        "require_view": require_view,
        "require_view_for_tables": sorted(store.require_view_for_tables),
    }


def get_saved_view_detail_payload(
    view_name: str,
    *,
    caller: Optional[CallerIdentity] = None,
) -> dict[str, Any]:
    """Build the ``GET /views/{view_name}`` metadata payload or raise 404."""
    store = load_saved_view_store()
    view = store.views.get(view_name.strip())
    if view is None or not is_caller_authorized_for_view(view, caller):
        raise HTTPException(status_code=404, detail=f"Saved view not found: {view_name}")
    is_exempt = bool(
        view.own_features_only and caller is not None and caller.has_any_role(view.exempt_roles)
    )
    return {"view": serialize_view_summary(view, is_exempt=is_exempt)}
