"""Group-specific deployment policies: strict validation, admin CRUD, and resolution (issue #2934).

Organization administrators assign complete ``deployment.json`` v1 documents to
organization-owned GeoLibre groups with an explicit integer ``priority``. After
a user signs in to the projects server, the client calls
``GET /api/deployment-policy/effective`` to retrieve the single highest-priority
policy matching the user's accepted GeoLibre organization and group memberships
(including memberships populated via OIDC group mappings or SCIM). Competing
policies are never merged; ties break deterministically by ascending ``groupId``.

Security boundary: group deployment policies govern the client experience
(plugins, interface, capabilities, data sources, service catalogs, branding,
and endpoints) by replacing the client's base ``deployment.json`` policy as a
complete document (except that ``plugins.fileAccess`` is rejected,
``sharing.shareUrl`` only permits ``"off"``, and omitting ``capabilities`` keeps
the base deployment's capabilities). They do not authorize access to projects,
data, or upstream services. Because a matched group policy can set
``plugins.registryUrl`` (HTTPS or loopback HTTP) and ``plugins.sideload: true``,
organization administrators with write access to group policies are trusted to
control which third-party external plugins members' clients may load.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, StrictInt
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from geolibre_server_api.account_lifecycle import record_audit_event
from geolibre_server_api.auth import (
    AuthPrincipal,
    get_clock,
    get_session,
    iso_ts,
    require_any_scope,
    require_scope,
)
from geolibre_server_api.group_policy_models import GroupDeploymentPolicy
from geolibre_server_api.org_models import Group, GroupMember, OrganizationMember
from geolibre_server_api.policy import require_organization_admin

# ---------------------------------------------------------------------------
# Deployment policy v1 schema constants (kept aligned with schema/deployment.schema.json)
# ---------------------------------------------------------------------------

DEPLOYMENT_POLICY_VERSION = 1
MAX_POLICY_JSON_BYTES = 256 * 1024
MIN_POLICY_PRIORITY = -1_000_000
MAX_POLICY_PRIORITY = 1_000_000

CAPABILITIES = (
    "project:edit",
    "data:add",
    "processing:run",
    "export:data",
    "plugins:install",
    "settings:manage",
)
EXPERIENCE_LEVELS = ("beginner", "intermediate", "advanced")
SERVICE_KINDS = ("wms", "wfs", "wmts", "xyz", "arcgis", "csw")
CATALOG_ENTRY_KEYS = ("id", "name", "kind", "category", "fields")
APP_NAME_MAX = 60
SAFE_INTEGER = 2**53 - 1
LOOPBACK = ("localhost", "127.0.0.1", "::1")

# Unicode whitespace removed by JS String.prototype.trim() (ECMAScript 2024).
JS_TRIM_WHITESPACE = (
    " \t\n\r\v\f\ufeff\u00a0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)

_OVERPASS_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_OVERPASS_OCTET = r"(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
OVERPASS_URL_PATTERN = re.compile(
    r"^(?:https://(?:"
    + _OVERPASS_OCTET
    + r"(?:\."
    + _OVERPASS_OCTET
    + r"){3}"
    + r"|(?:"
    + _OVERPASS_LABEL
    + r"\.)*(?=[A-Za-z0-9-]*[A-Za-z])"
    + _OVERPASS_LABEL
    + r")"
    + r"|http://(?:localhost|127\.0\.0\.1|\[::1\]))"
    + r"(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[0-9]{1,4}))?"
    + r"(?:/[^\s?#]*)?$"
)

FIELD_KINDS: dict[str, dict[str, str]] = {
    "interface": {
        "enabled": "bool",
        "level": "level",
        "lock": "bool",
        "hiddenDataSources": "ids",
        "hiddenPlugins": "ids",
        "hiddenMenus": "ids",
        "hiddenMenuItems": "ids",
    },
    "plugins": {
        "registryUrl": "registry",
        "allowed": "ids",
        "blocked": "ids",
        "sideload": "bool",
        "defaultActive": "ids",
        "openPanel": "trimmed_nonblank",
    },
    "services": {"builtins": "bool", "catalog": "catalog"},
    "basemaps": {"regional": "bool"},
    "sharing": {"shareUrl": "share", "collabUrl": "collab", "embedOrigins": "origins"},
    "geolens": {"url": "geolens"},
    "osm": {"overpassUrl": "overpass"},
    "ai": {"enabled": "bool", "model": "nonblank"},
    "branding": {"appName": "appname", "welcome": "bool"},
}

ALLOWED_TOP_LEVEL_KEYS = frozenset({"$schema", "version", "capabilities", *FIELD_KINDS})


class GroupPolicyValidationError(ValueError):
    """Raised when a group deployment policy fails strict schema validation."""


def _fail(path: str, problem: str) -> None:
    prefix = f"policy.{path}" if path else "policy"
    raise GroupPolicyValidationError(f"{prefix} {problem}")


def _validate_ids(path: str, value: Any) -> list[str]:
    if not isinstance(value, list):
        _fail(path, "must be a list of unique nonblank strings")
    seen: set[str] = set()
    out: list[str] = []
    for index, item in enumerate(value):
        if not isinstance(item, str) or not item.strip(JS_TRIM_WHITESPACE):
            _fail(f"{path}[{index}]", "must be a nonblank string")
        trimmed = item.strip(JS_TRIM_WHITESPACE)
        if trimmed in seen:
            _fail(f"{path}[{index}]", "is a duplicate after trimming")
        seen.add(trimmed)
        out.append(trimmed)
    return out


def _is_valid_field_value(value: Any) -> bool:
    if isinstance(value, bool):
        return True
    if isinstance(value, str):
        return True
    if isinstance(value, int):
        return abs(value) <= SAFE_INTEGER
    if isinstance(value, float):
        if not math.isfinite(value):
            return False
        return not value.is_integer() or abs(value) <= SAFE_INTEGER
    return False


def _validate_catalog(path: str, value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        _fail(path, "must be a list")
    seen_ids: set[str] = set()
    out: list[dict[str, Any]] = []
    for index, entry in enumerate(value):
        here = f"{path}[{index}]"
        if not isinstance(entry, dict):
            _fail(here, "must be an object")
        for key in entry:
            if key not in CATALOG_ENTRY_KEYS:
                _fail(f"{here}.{key}", "is not a known key")
        for req in ("id", "name"):
            raw_val = entry.get(req)
            if not isinstance(raw_val, str) or not raw_val.strip(JS_TRIM_WHITESPACE):
                _fail(f"{here}.{req}", "must be a nonblank string")
        service_id = entry["id"].strip(JS_TRIM_WHITESPACE)
        if service_id in seen_ids:
            _fail(f"{here}.id", "is a duplicate after trimming")
        if entry.get("kind") not in SERVICE_KINDS:
            _fail(f"{here}.kind", "must be one of: " + ", ".join(SERVICE_KINDS))
        if "category" in entry and not isinstance(entry["category"], str):
            _fail(f"{here}.category", "must be a string")
        fields = entry.get("fields")
        if (
            not isinstance(fields, dict)
            or not fields
            or not all(_is_valid_field_value(val) for val in fields.values())
        ):
            _fail(
                f"{here}.fields",
                "must be a nonempty object of strings, booleans, or finite safe numbers",
            )
        seen_ids.add(service_id)
        item: dict[str, Any] = {
            "id": service_id,
            "name": entry["name"].strip(JS_TRIM_WHITESPACE),
            "kind": entry["kind"],
            "fields": dict(fields),
        }
        if "category" in entry:
            item["category"] = entry["category"]
        out.append(item)
    return out


def _validate_service_url(
    path: str,
    value: str,
    schemes: tuple[str, ...],
    loopback_schemes: tuple[str, ...],
    loopback_hosts: tuple[str, ...],
    *,
    forbid_query_or_fragment: bool = False,
) -> str:
    if re.search(r"\s", value):
        _fail(path, "must not contain whitespace")
    try:
        parsed = urlsplit(value)
    except ValueError:
        _fail(path, "is not a valid URL")
    if parsed.username or parsed.password:
        _fail(path, "must not embed credentials")
    if forbid_query_or_fragment and (
        parsed.query or parsed.fragment or "?" in value or "#" in value
    ):
        _fail(path, "must not include query parameters or a fragment")
    if re.search(r"[^A-Za-z0-9.\-:\[\]]", parsed.netloc):
        _fail(path, "has an invalid host authority")
    try:
        parsed.port
    except ValueError:
        _fail(path, "has an invalid port")
    if parsed.scheme in loopback_schemes and parsed.hostname in loopback_hosts:
        return value
    if parsed.scheme not in schemes or not parsed.hostname:
        allowed_hosts = "/".join(loopback_hosts)
        _fail(
            path,
            f"must be a {schemes[0]}:// URL (or {loopback_schemes[0]}:// on {allowed_hosts})",
        )
    return value


def _is_origin(item: Any) -> bool:
    if not isinstance(item, str):
        return False
    if item == "*":
        return True
    if not re.fullmatch(r"https?://[^/\s?#]+", item):
        return False
    try:
        parsed = urlsplit(item)
        parsed.port
    except ValueError:
        return False
    return bool(parsed.hostname) and not parsed.username and not parsed.password


def _validate_origins(path: str, value: Any) -> list[str]:
    if not isinstance(value, list):
        _fail(path, "must be a list")
    out: list[str] = []
    for index, item in enumerate(value):
        if not _is_origin(item):
            _fail(
                f"{path}[{index}]",
                'must be "*" or an http(s) origin such as https://portal.example.com',
            )
        if item in out:
            _fail(f"{path}[{index}]", "is a duplicate")
        out.append(item)
    return out


def _validate_field(path: str, kind: str, value: Any) -> Any:
    if kind == "bool":
        if type(value) is not bool:
            _fail(path, "must be a boolean")
        return value
    if kind == "nonblank":
        if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
            _fail(path, "must be a nonblank string")
        return value
    if kind == "trimmed_nonblank":
        if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
            _fail(path, "must be a nonblank string")
        return value.strip(JS_TRIM_WHITESPACE)
    if kind == "level":
        if value not in EXPERIENCE_LEVELS:
            _fail(path, "must be one of: " + ", ".join(EXPERIENCE_LEVELS))
        return value
    if kind == "ids":
        return _validate_ids(path, value)
    if kind == "catalog":
        return _validate_catalog(path, value)
    if kind == "origins":
        return _validate_origins(path, value)
    if kind == "appname":
        if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
            _fail(path, "must be a nonblank string")
        if len(value) > APP_NAME_MAX:
            _fail(path, f"must be at most {APP_NAME_MAX} characters")
        return value
    if not isinstance(value, str):
        _fail(path, "must be a string")
    if kind == "registry":
        return _validate_service_url(path, value, ("https",), ("http",), LOOPBACK)
    if kind == "share":
        if value != "off":
            _fail(
                path,
                'must be "off" in group deployment policies '
                "(redirecting shareUrl to another host is not permitted)",
            )
        return value
    if kind == "collab":
        return _validate_service_url(path, value, ("wss",), ("ws",), LOOPBACK)
    if kind == "geolens":
        if value not in ("off", "same-origin"):
            if not value.startswith(("http://", "https://")):
                _fail(path, 'must be "off", "same-origin", or an http(s):// URL')
            _validate_service_url(
                path,
                value,
                ("https",),
                ("http",),
                LOOPBACK,
                forbid_query_or_fragment=True,
            )
        return value
    if kind == "overpass":
        if re.search(r"\s", value):
            _fail(path, "must not contain whitespace")
        if "?" in value or "#" in value:
            _fail(path, "must not include query parameters or a fragment")
        _validate_service_url(path, value, ("https",), ("http",), LOOPBACK)
        if not OVERPASS_URL_PATTERN.fullmatch(value):
            _fail(
                path,
                "must be a lowercase https:// URL (or http:// on localhost/127.0.0.1/[::1]) "
                "with a DNS or IPv4 host, a port up to 65535, and a path",
            )
        return value
    return value  # pragma: no cover - exhaustive over FIELD_KINDS


def validate_group_deployment_policy(doc: Any) -> dict[str, Any]:
    """Validate a complete ``deployment.json`` v1 policy for group assignment.

    Returns the normalized policy dictionary (with ``$schema`` removed) or raises
    ``GroupPolicyValidationError``. Rejects ``plugins.fileAccess`` because local
    file allowlists are only honoured from machine-wide desktop policy files.
    """
    if not isinstance(doc, dict):
        _fail("", "must be a JSON object")
    version = doc.get("version")
    if type(version) is not int or version != DEPLOYMENT_POLICY_VERSION:
        _fail("version", f"must be the integer {DEPLOYMENT_POLICY_VERSION}")
    for key in doc:
        if key not in ALLOWED_TOP_LEVEL_KEYS:
            _fail(key, "is not a known key")
    if "$schema" in doc and not isinstance(doc["$schema"], str):
        _fail("$schema", "must be a string")

    out: dict[str, Any] = {"version": DEPLOYMENT_POLICY_VERSION}
    if "capabilities" in doc:
        raw_caps = doc["capabilities"]
        if not isinstance(raw_caps, list):
            _fail("capabilities", "must be a list")
        capabilities: list[str] = []
        for index, item in enumerate(raw_caps):
            if not isinstance(item, str) or item not in CAPABILITIES:
                _fail(f"capabilities[{index}]", "must be one of: " + ", ".join(CAPABILITIES))
            if item in capabilities:
                _fail(f"capabilities[{index}]", "is a duplicate")
            capabilities.append(item)
        out["capabilities"] = capabilities

    for section, kinds in FIELD_KINDS.items():
        if section not in doc:
            continue
        body = doc[section]
        if not isinstance(body, dict):
            _fail(section, "must be an object")
        for key in body:
            if section == "plugins" and key == "fileAccess":
                _fail(
                    "plugins.fileAccess",
                    "is only allowed in machine-wide desktop deployment.json files "
                    "and cannot be assigned via group deployment policies",
                )
            if key not in kinds:
                _fail(f"{section}.{key}", "is not a known key")
        out[section] = {
            key: _validate_field(f"{section}.{key}", kind, body[key])
            for key, kind in kinds.items()
            if key in body
        }

    encoded = json.dumps(out, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(encoded) > MAX_POLICY_JSON_BYTES:
        _fail("", f"exceeds the {MAX_POLICY_JSON_BYTES}-byte limit")
    return out


def _parse_and_validate_stored_policy(policy_json: str) -> dict[str, Any]:
    """Re-validate a persisted policy before serving it so corrupt rows never leak."""
    try:
        parsed = json.loads(policy_json)
        return validate_group_deployment_policy(parsed)
    except (ValueError, GroupPolicyValidationError):
        raise HTTPException(500, "stored group deployment policy is invalid") from None


# ---------------------------------------------------------------------------
# Request / response models and serialization
# ---------------------------------------------------------------------------


class GroupDeploymentPolicyPutBody(BaseModel):
    """Assign or replace a group's complete deployment policy and priority."""

    priority: StrictInt = Field(default=0, ge=MIN_POLICY_PRIORITY, le=MAX_POLICY_PRIORITY)
    policy: dict[str, Any]

    model_config = {"extra": "forbid", "populate_by_name": True}


class GroupDeploymentPolicyPatchBody(BaseModel):
    """Update priority and/or policy on an existing group deployment policy."""

    priority: StrictInt | None = Field(default=None, ge=MIN_POLICY_PRIORITY, le=MAX_POLICY_PRIORITY)
    policy: dict[str, Any] | None = None

    model_config = {"extra": "forbid", "populate_by_name": True}


def _group_policy_json(row: GroupDeploymentPolicy, group: Group) -> dict[str, Any]:
    return {
        "groupId": row.group_id,
        "groupName": group.name,
        "organizationId": group.organization_id,
        "priority": row.priority,
        "policy": _parse_and_validate_stored_policy(row.policy_json),
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    }


def _require_organization_group(session: Session, organization_id: str, group_id: str) -> Group:
    group = session.get(Group, group_id)
    if group is None or group.organization_id != organization_id:
        raise HTTPException(404, "group not found in organization")
    return group


# ---------------------------------------------------------------------------
# Router
# ---------------------------------------------------------------------------


def build_group_policy_router() -> APIRouter:
    """Build admin CRUD and user effective-policy routes for group deployment policies."""
    router = APIRouter()

    @router.get("/api/organizations/{organization_id}/deployment-policies")
    def list_organization_group_policies(
        organization_id: str,
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "read:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=False)
        response.headers["Cache-Control"] = "private, no-store"
        rows = session.execute(
            select(GroupDeploymentPolicy, Group)
            .join(Group, Group.id == GroupDeploymentPolicy.group_id)
            .where(Group.organization_id == organization_id)
            .order_by(GroupDeploymentPolicy.priority.desc(), GroupDeploymentPolicy.group_id.asc())
        ).all()
        return {"policies": [_group_policy_json(row, group) for row, group in rows]}

    @router.get("/api/organizations/{organization_id}/groups/{group_id}/deployment-policy")
    def get_group_deployment_policy(
        organization_id: str,
        group_id: str,
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "read:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=False)
        response.headers["Cache-Control"] = "private, no-store"
        group = _require_organization_group(session, organization_id, group_id)
        row = session.get(GroupDeploymentPolicy, group.id)
        if row is None:
            raise HTTPException(404, "group deployment policy not found")
        return {"groupPolicy": _group_policy_json(row, group)}

    @router.put("/api/organizations/{organization_id}/groups/{group_id}/deployment-policy")
    def put_group_deployment_policy(
        organization_id: str,
        group_id: str,
        body: GroupDeploymentPolicyPutBody,
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        response.headers["Cache-Control"] = "private, no-store"
        group = _require_organization_group(session, organization_id, group_id)
        try:
            normalized = validate_group_deployment_policy(body.policy)
        except GroupPolicyValidationError as exc:
            raise HTTPException(422, str(exc)) from None

        now_ts = get_clock(request)()
        now_iso = iso_ts(now_ts)
        serialized = json.dumps(normalized, separators=(",", ":"), allow_nan=False)

        row = session.get(GroupDeploymentPolicy, group.id)
        if row is None:
            row = GroupDeploymentPolicy(
                group_id=group.id,
                priority=body.priority,
                policy_json=serialized,
                updated_by_id=principal.account.id,
                created_at=now_iso,
                updated_at=now_iso,
            )
            session.add(row)
        else:
            row.priority = body.priority
            row.policy_json = serialized
            row.updated_by_id = principal.account.id
            row.updated_at = now_iso

        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=principal.account.id,
            organization_id=organization_id,
            action="org.group_deployment_policy.upsert",
            resource_type="group_deployment_policy",
            resource_id=group.id,
            detail={"groupId": group.id, "priority": body.priority},
        )
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(
                409, "group deployment policy changed concurrently; retry"
            ) from None
        return {"groupPolicy": _group_policy_json(row, group)}

    @router.patch("/api/organizations/{organization_id}/groups/{group_id}/deployment-policy")
    def patch_group_deployment_policy(
        organization_id: str,
        group_id: str,
        body: GroupDeploymentPolicyPatchBody,
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        response.headers["Cache-Control"] = "private, no-store"
        group = _require_organization_group(session, organization_id, group_id)
        if body.priority is None and body.policy is None:
            raise HTTPException(422, "at least one of priority or policy is required")

        row = session.get(GroupDeploymentPolicy, group.id)
        if row is None:
            raise HTTPException(404, "group deployment policy not found")

        if body.policy is not None:
            try:
                normalized = validate_group_deployment_policy(body.policy)
            except GroupPolicyValidationError as exc:
                raise HTTPException(422, str(exc)) from None
            row.policy_json = json.dumps(normalized, separators=(",", ":"), allow_nan=False)
        if body.priority is not None:
            row.priority = body.priority

        now_ts = get_clock(request)()
        row.updated_by_id = principal.account.id
        row.updated_at = iso_ts(now_ts)
        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=principal.account.id,
            organization_id=organization_id,
            action="org.group_deployment_policy.update",
            resource_type="group_deployment_policy",
            resource_id=group.id,
            detail={"groupId": group.id, "priority": row.priority},
        )
        session.commit()
        return {"groupPolicy": _group_policy_json(row, group)}

    @router.delete(
        "/api/organizations/{organization_id}/groups/{group_id}/deployment-policy",
        status_code=204,
    )
    def delete_group_deployment_policy(
        organization_id: str,
        group_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        group = _require_organization_group(session, organization_id, group_id)
        deleted = session.execute(
            delete(GroupDeploymentPolicy).where(GroupDeploymentPolicy.group_id == group.id)
        )
        if deleted.rowcount:
            record_audit_event(
                session,
                timestamp=get_clock(request)(),
                actor_account_id=principal.account.id,
                organization_id=organization_id,
                action="org.group_deployment_policy.delete",
                resource_type="group_deployment_policy",
                resource_id=group.id,
                detail={"groupId": group.id},
            )
            session.commit()
        return Response(status_code=204, headers={"Cache-Control": "private, no-store"})

    @router.get("/api/deployment-policy/effective")
    def get_effective_deployment_policy(
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """Return the highest-priority group deployment policy matching this user.

        Resolves accepted GeoLibre organization and group memberships (including
        memberships populated via OIDC group mappings or SCIM). Returns
        ``{"policy": null, "assignment": null}`` when no assigned group matches.
        """
        response.headers["Cache-Control"] = "private, no-store"
        match = session.execute(
            select(GroupDeploymentPolicy, Group)
            .join(Group, Group.id == GroupDeploymentPolicy.group_id)
            .join(
                GroupMember,
                (GroupMember.group_id == Group.id)
                & (GroupMember.account_id == principal.account.id)
                & (GroupMember.status == "accepted"),
            )
            .join(
                OrganizationMember,
                (OrganizationMember.organization_id == Group.organization_id)
                & (OrganizationMember.account_id == principal.account.id),
            )
            .where(Group.organization_id.is_not(None))
            .order_by(GroupDeploymentPolicy.priority.desc(), GroupDeploymentPolicy.group_id.asc())
            .limit(1)
        ).first()
        if match is None:
            return {"policy": None, "assignment": None}
        row, group = match
        policy = _parse_and_validate_stored_policy(row.policy_json)
        return {
            "policy": policy,
            "assignment": {
                "groupId": row.group_id,
                "groupName": group.name,
                "organizationId": group.organization_id,
                "priority": row.priority,
                "updatedAt": row.updated_at,
            },
        }

    return router
