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
from collections.abc import Callable, Mapping
from typing import Any
from urllib.parse import urlsplit

# When loaded standalone via spec_from_file_location (as `/usr/local/lib/geolibre/group_policies.py`
# in the web container), `__package__` is empty and only the stdlib deployment policy
# validator is exposed. Inside an actual `geolibre_server_api` package import
# (`__package__ == "geolibre_server_api"`), let any missing web/DB dependency raise
# ImportError loudly instead of silently skipping router registration.
_STANDALONE_CONTAINER_LOAD = not __package__
if not _STANDALONE_CONTAINER_LOAD:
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

    _HAS_SERVER_API_DEPS = True
else:  # pragma: no cover - stdlib-only load in the container entrypoint
    _HAS_SERVER_API_DEPS = False

# ---------------------------------------------------------------------------
# Deployment policy v1 schema constants (kept aligned with schema/deployment.schema.json)
# Shared by both the projects-and-identity server (group deployment policies)
# and the Docker container entrypoint (deployment.json builder).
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
SHARE_LOOPBACK = ("localhost", "127.0.0.1")
LOOPBACK = ("localhost", "127.0.0.1", "::1")

# Unicode whitespace removed by JS String.prototype.trim() (ECMAScript 2024).
JS_TRIM_WHITESPACE = (
    " \t\n\r\v\f\ufeff\u00a0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)

_OVERPASS_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_OVERPASS_OCTET = r"(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
OVERPASS_URL_PATTERN_STR = (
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
OVERPASS_URL_PATTERN = re.compile(OVERPASS_URL_PATTERN_STR)

# Section -> {field: value kind} for full deployment.json v1 (container/desktop).
CONTAINER_FIELD_KINDS: dict[str, dict[str, str]] = {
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
        "registryUrl": "nonblank",
        "allowed": "ids",
        "blocked": "ids",
        "disabledBuiltins": "ids",
        "sideload": "bool",
        "defaultActive": "ids",
        "openPanel": "nonblank",
        "fileAccess": "file_access",
        "registrySigningKeys": "signing_keys",
        "publisherKeys": "signing_keys",
        "requireBundleHash": "bool",
        "requirePublisherSignature": "bool",
        "requireSandboxForUntrusted": "bool",
    },
    "services": {"builtins": "bool", "catalog": "catalog"},
    "layerLibrary": {"url": "nonblank"},
    "basemaps": {"regional": "bool", "keylessGoogle": "bool", "unreviewed": "bool"},
    "sharing": {"shareUrl": "share", "collabUrl": "collab", "embedOrigins": "origins"},
    "geolens": {"url": "geolens"},
    "osm": {"overpassUrl": "overpass"},
    "ai": {
        "enabled": "bool",
        "model": "nonblank",
        "providers": "ai_providers",
        "endpoints": "network_origins",
    },
    "network": {
        "mode": "network_mode",
        "allowedOrigins": "network_origins",
        "remoteDatasetHosts": "network_hosts",
        "databaseHosts": "database_hosts",
    },
    "branding": {"appName": "appname", "welcome": "bool"},
}

# ai.providers entries: the assistant provider ids of lib/assistant/provider.ts,
# same order as the schema enum; docker/tests checks the drift.
AI_PROVIDER_IDS = (
    "google",
    "anthropic",
    "openai",
    "chatgpt",
    "openrouter",
    "vercel",
    "trustedrouter",
    "ollama",
    "webgpu",
    "bedrock",
    "custom",
)
# Network egress modes (strict offline / institutional); same order as the schema enum.
NETWORK_MODES = ("online", "strict-offline", "institutional")
# A remote dataset host entry (network.remoteDatasetHosts): host, host:port, *.suffix or *.
# Same source as the JSON Schema and deployment-policy.ts; docker/tests checks the drift.
REMOTE_DATASET_HOST_PATTERN_STR = (
    r"^(\*|(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?"
    r"(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)$"
)
REMOTE_DATASET_HOST_PATTERN = re.compile(REMOTE_DATASET_HOST_PATTERN_STR)
# A database host entry (network.databaseHosts): host, host:port, [ipv6]:port or *,
# the exact-host format the sidecar's GEOLIBRE_POSTGIS_HOSTS / GEOLIBRE_MSSQL_HOSTS accept
# (db_common.parse_host_allowlist): no *.suffix wildcard, and * must stand alone.
DATABASE_HOST_PATTERN_STR = (
    r"^(\*|(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?"
    r"(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*)(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)$"
)
DATABASE_HOST_PATTERN = re.compile(DATABASE_HOST_PATTERN_STR)

# Registry / publisher signing keys (plugins.registrySigningKeys, plugins.publisherKeys);
# same rules as $defs/signingKey in the schema and readSigningKeys in deployment-policy.ts.
SIGNING_KEY_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SIGNING_PUBLIC_KEY_PATTERN = re.compile(r"^[A-Za-z0-9+/_-]{43}=?$")
SIGNING_KEYS_MAX = 32
SIGNING_KEY_KEYS = ("keyId", "alg", "publicKey")
# Section -> {field: value kind} for group deployment policies (server-assigned).
FIELD_KINDS: dict[str, dict[str, str]] = {
    **CONTAINER_FIELD_KINDS,
    "plugins": {
        "registryUrl": "registry",
        "allowed": "ids",
        "blocked": "ids",
        "disabledBuiltins": "ids",
        "sideload": "bool",
        "defaultActive": "ids",
        "openPanel": "trimmed_nonblank",
    },
    "layerLibrary": {"url": "layer_library"},
}

SECTION_KEYS = {
    "capabilities": None,
    **{s: tuple(f) for s, f in CONTAINER_FIELD_KINDS.items()},
}
ALLOWED_TOP_LEVEL_KEYS = frozenset({"$schema", "version", "capabilities", *CONTAINER_FIELD_KINDS})


class PolicyValidationError(ValueError):
    """Raised when a deployment.json v1 policy document fails strict validation."""


class GroupPolicyValidationError(PolicyValidationError):
    """Raised when a group deployment policy fails strict schema validation."""


def redact_url_for_log(url: str) -> str:
    """Drop any query or fragment before a URL is logged, since it may carry a token."""
    clean = re.split(r"[?#]", url, maxsplit=1)[0]
    return clean if clean == url else clean + "[redacted]"


def _raise_error(
    error_cls: type[PolicyValidationError],
    label: str,
    path: str,
    problem: str,
    *,
    dotted: bool,
    trailing_period: bool,
) -> None:
    if dotted:
        prefix = f"{label}.{path}" if path else label
    else:
        prefix = f"{label} {path}" if path else label
    suffix = "." if trailing_period and not problem.endswith(".") else ""
    raise error_cls(f"{prefix} {problem}{suffix}")


def is_valid_field_value(value: Any) -> bool:
    """True for a catalog field value: string, boolean, or finite safe number."""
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


_is_valid_field_value = is_valid_field_value


def is_valid_origin(item: Any) -> bool:
    """True for '*' or a bare http(s) origin with a valid host and port, no credentials."""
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


_is_origin = is_valid_origin


def check_service_entry(
    entry: Any,
    seen_ids: set[str],
    problem: Callable[[str, str | None], Any],
) -> dict[str, Any]:
    """Validate one service catalog entry and return its normalized form.

    Shared across GEOLIBRE_SERVICES_FILE, container deployment.json, and group
    deployment policies so all three enforce identical entry semantics.
    """
    if not isinstance(entry, dict):
        problem("object", None)
    for key in ("id", "name"):
        if not isinstance(entry.get(key), str) or not entry[key].strip(JS_TRIM_WHITESPACE):
            problem("nonblank", key)
    service_id = entry["id"].strip(JS_TRIM_WHITESPACE)
    if service_id in seen_ids:
        problem("duplicate", "id")
    if entry.get("kind") not in SERVICE_KINDS:
        problem("kind", "kind")
    if "category" in entry and not isinstance(entry["category"], str):
        problem("category", "category")
    fields = entry.get("fields")
    if (
        not isinstance(fields, dict)
        or not fields
        or not all(is_valid_field_value(value) for value in fields.values())
    ):
        problem("fields", "fields")
    seen_ids.add(service_id)
    service: dict[str, Any] = {
        "id": service_id,
        "name": entry["name"].strip(JS_TRIM_WHITESPACE),
        "kind": entry["kind"],
        "fields": dict(fields),
    }
    if "category" in entry:
        service["category"] = entry["category"]
    return service


def validate_service_url(
    name: str,
    value: str,
    schemes: tuple[str, ...],
    loopback_schemes: tuple[str, ...],
    loopback_hosts: tuple[str, ...],
    *,
    forbid_whitespace: bool = False,
    forbid_query_or_fragment: bool = False,
    validate_port: bool = False,
    include_bad_value: bool = False,
    error_cls: type[PolicyValidationError] = PolicyValidationError,
    trailing_period: bool = True,
) -> str:
    """Validate a self-hosted service URL against scheme, credential, and host rules."""
    suffix = "." if trailing_period else ""
    if forbid_whitespace and re.search(r"\s", value):
        raise error_cls(f"{name} must not contain whitespace{suffix}")
    try:
        parsed = urlsplit(value)
    except ValueError as error:
        raise error_cls(f"{name} is not a valid URL{suffix}") from error
    if parsed.username or parsed.password:
        raise error_cls(f"{name} must not embed credentials{suffix}")
    if forbid_query_or_fragment and (
        parsed.query or parsed.fragment or "?" in value or "#" in value
    ):
        raise error_cls(f"{name} must not include query parameters or a fragment{suffix}")
    if re.search(r"[^A-Za-z0-9.\-:\[\]]", parsed.netloc):
        if include_bad_value:
            raise error_cls(
                f"{name} host may contain only letters, digits, dots, hyphens, "
                f"colons, and brackets, not {parsed.netloc!r}{suffix}"
            )
        raise error_cls(f"{name} has an invalid host authority{suffix}")
    if validate_port:
        try:
            parsed.port
        except ValueError as error:
            raise error_cls(f"{name} has an invalid port{suffix}") from error
    if parsed.scheme in loopback_schemes and parsed.hostname in loopback_hosts:
        return value
    if parsed.scheme not in schemes or not parsed.netloc or (validate_port and not parsed.hostname):
        allowed_hosts = "/".join(loopback_hosts)
        bad_suffix = f", not {redact_url_for_log(value)!r}" if include_bad_value else ""
        raise error_cls(
            f"{name} must be a {schemes[0]}:// URL "
            f"(or {loopback_schemes[0]}:// on {allowed_hosts}){bad_suffix}{suffix}"
        )
    return value


def check_layer_library_url(
    name: str,
    value: str,
    *,
    error_cls: type[PolicyValidationError] = PolicyValidationError,
    trailing_period: bool = True,
) -> str:
    """Validate a Layer Library bundle URL shared by the env var and group policies.

    Args:
        name: Field or variable name used in error messages.
        value: An absolute URL, or one relative to the app such as
            ``/layers/library.json``.
        error_cls: Exception subclass to raise on validation failures.
        trailing_period: Whether error messages end with a period.

    Returns:
        The value unchanged.
    """
    suffix = "." if trailing_period else ""
    # The client trims JavaScript whitespace, which includes U+FEFF; "\s" does not.
    if not value or re.search(r"\s", value) or set(value) & set(JS_TRIM_WHITESPACE):
        raise error_cls(f"{name} must be nonblank and must not contain whitespace{suffix}")
    # No scheme means relative to the app, except that browsers read two leading
    # slashes (of either kind) as another host.
    if not re.match(r"[A-Za-z][A-Za-z0-9+.\-]*:|[/\\]{2}", value):
        return value
    return validate_service_url(
        name,
        value,
        ("https",),
        ("http",),
        LOOPBACK,
        validate_port=True,
        error_cls=error_cls,
        trailing_period=trailing_period,
    )


def check_overpass_url(
    name: str,
    value: str,
    *,
    reject_container_http: bool,
    error_cls: type[PolicyValidationError] = PolicyValidationError,
    trailing_period: bool = True,
    validate_port: bool = False,
    include_bad_value: bool = False,
) -> str:
    """Validate an Overpass API URL shared by env vars, container policy, and group policy."""
    suffix = "." if trailing_period else ""
    if re.search(r"\s", value):
        raise error_cls(f"{name} must not contain whitespace{suffix}")
    if "?" in value or "#" in value:
        raise error_cls(f"{name} must not include query parameters or a fragment{suffix}")
    validate_service_url(
        name,
        value,
        ("https",),
        ("http",),
        LOOPBACK,
        validate_port=validate_port,
        include_bad_value=include_bad_value,
        error_cls=error_cls,
        trailing_period=trailing_period,
    )
    if not OVERPASS_URL_PATTERN.fullmatch(value):
        raise error_cls(
            f"{name} must be a lowercase https:// URL (or http:// on "
            "localhost/127.0.0.1/[::1]) with a DNS or IPv4 host, a port up to 65535, "
            f"and a path{suffix}"
        )
    if reject_container_http and value.startswith("http://"):
        raise error_cls(
            f"{name} must use https:// in the container: the web build's CSP "
            f"blocks plain http://, and loopback would mean each viewer's own machine{suffix}"
        )
    return value


def validate_deployment_policy(
    doc: Any,
    *,
    label: str = "policy",
    mode: str = "container",
    max_bytes: int | None = None,
    error_cls: type[PolicyValidationError] | None = None,
) -> dict[str, Any]:
    """Validate a deployment.json v1 policy document strictly and return normalized output.

    Args:
        doc: Decoded JSON document.
        label: Source label included in error messages (e.g. ``"GEOLIBRE_DEPLOYMENT_FILE"``
            for container boots or ``"policy"`` for group policies).
        mode: ``"container"`` for deployment.json files and container boots, or
            ``"group"`` for server-assigned group policies (forbids ``plugins.fileAccess``,
            restricts ``sharing.shareUrl`` to ``"off"``, validates ``plugins.registryUrl``
            as a service URL, trims ``plugins.openPanel``, and allows loopback Overpass HTTP).
        max_bytes: Optional maximum UTF-8 JSON size in bytes.
        error_cls: Exception subclass to raise on validation failures.

    Returns:
        Normalized policy dictionary with ``$schema`` removed.
    """
    is_group = mode == "group"
    if mode not in ("container", "group"):
        raise ValueError(f"Unsupported deployment policy validation mode: {mode!r}")
    err_type = error_cls or (GroupPolicyValidationError if is_group else PolicyValidationError)
    dotted = is_group
    trailing_period = not is_group
    field_kinds = FIELD_KINDS if is_group else CONTAINER_FIELD_KINDS

    def fail(path: str, problem: str) -> None:
        _raise_error(
            err_type,
            label,
            path,
            problem,
            dotted=dotted,
            trailing_period=trailing_period,
        )

    def qualified_name(path: str) -> str:
        return f"{label}.{path}" if dotted else f"{label} {path}"

    def validate_ids(path: str, value: Any) -> list[str]:
        if not isinstance(value, list):
            fail(
                path,
                "must be a list of unique nonblank strings"
                if is_group
                else "must be a list of strings",
            )
        seen: set[str] = set()
        out: list[str] = []
        for index, item in enumerate(value):
            if not isinstance(item, str) or not item.strip(JS_TRIM_WHITESPACE):
                fail(f"{path}[{index}]", "must be a nonblank string")
            trimmed = item.strip(JS_TRIM_WHITESPACE)
            if trimmed in seen:
                fail(f"{path}[{index}]", "is a duplicate after trimming")
            seen.add(trimmed)
            out.append(trimmed)
        return out

    def validate_catalog(path: str, value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            fail(path, "must be a list")
        seen_ids: set[str] = set()
        out: list[dict[str, Any]] = []
        for index, entry in enumerate(value):
            here = f"{path}[{index}]"
            if isinstance(entry, dict):
                for key in entry:
                    if key not in CATALOG_ENTRY_KEYS:
                        fail(f"{here}.{key}", "is not a known key")

            def problem(kind: str, key: str | None, here: str = here) -> None:
                where = here if key is None else f"{here}.{key}"
                messages = {
                    "object": "must be an object",
                    "nonblank": "must be a nonblank string",
                    "duplicate": "is a duplicate after trimming",
                    "kind": "must be one of: " + ", ".join(SERVICE_KINDS),
                    "category": "must be a string",
                    "fields": (
                        "must be a nonempty object of strings, booleans, or finite safe numbers"
                        if is_group
                        else "must be a nonempty object of strings, booleans, or finite numbers "
                        "with integers within the safe-integer range"
                    ),
                }
                fail(where, messages[kind])

            out.append(check_service_entry(entry, seen_ids, problem))
        return out

    def validate_origins(path: str, value: Any) -> list[str]:
        if not isinstance(value, list):
            fail(path, "must be a list")
        out: list[str] = []
        for index, item in enumerate(value):
            if not is_valid_origin(item):
                fail(
                    f"{path}[{index}]",
                    'must be "*" or an http(s) origin such as https://portal.example.com',
                )
            if item in out:
                fail(f"{path}[{index}]", "is a duplicate")
            out.append(item)
        return out

    def validate_network_origins(path: str, value: Any) -> list[str]:
        """Like embedOrigins, but a concrete origin only: "*" would void strict mode."""
        if not isinstance(value, list):
            fail(path, "must be a list")
        out: list[str] = []
        for index, item in enumerate(value):
            if item == "*" or not is_valid_origin(item) or "@" in str(item):
                fail(
                    f"{path}[{index}]",
                    "must be an http(s) origin such as https://tiles.example.com",
                )
            if item in out:
                fail(f"{path}[{index}]", "is a duplicate")
            out.append(item)
        return out

    def validate_network_hosts(path: str, value: Any) -> list[str]:
        """Remote dataset hosts: host, host:port, *.suffix or *."""
        if not isinstance(value, list):
            fail(path, "must be a list")
        out: list[str] = []
        for index, item in enumerate(value):
            if not isinstance(item, str) or not REMOTE_DATASET_HOST_PATTERN.fullmatch(item):
                fail(
                    f"{path}[{index}]",
                    "must be a host name such as data.example.com, *.example.com or *",
                )
            if item in out:
                fail(f"{path}[{index}]", "is a duplicate")
            out.append(item)
        return out

    def validate_database_hosts(path: str, value: Any) -> list[str]:
        """Database hosts the sidecar may connect to: host[:port], [ipv6]:port or *."""
        if not isinstance(value, list):
            fail(path, "must be a list")
        out: list[str] = []
        for index, item in enumerate(value):
            if not isinstance(item, str) or not DATABASE_HOST_PATTERN.fullmatch(item):
                fail(
                    f"{path}[{index}]",
                    "must be a database host such as db.example.com:5432, [2001:db8::1]:5432 or *",
                )
            if item in out:
                fail(f"{path}[{index}]", "is a duplicate")
            out.append(item)
        if "*" in out and len(out) > 1:
            fail(path, "must list '*' alone or exact host[:port] entries, not both")
        return out

    def validate_ai_providers(path: str, value: Any) -> list[str]:
        """Assistant providers a deployment allows; empty disables the assistant."""
        if not isinstance(value, list):
            fail(path, "must be a list")
        out: list[str] = []
        for index, item in enumerate(value):
            if not isinstance(item, str) or item not in AI_PROVIDER_IDS:
                fail(f"{path}[{index}]", "must be one of: " + ", ".join(AI_PROVIDER_IDS))
            if item in out:
                fail(f"{path}[{index}]", "is a duplicate")
            out.append(item)
        return out

    def validate_signing_keys(path: str, value: Any) -> list[dict[str, str]]:
        """Ed25519 public keys for registry or publisher signatures."""
        if not isinstance(value, list):
            fail(path, "must be a list of signing keys")
        if len(value) > SIGNING_KEYS_MAX:
            fail(path, f"must have at most {SIGNING_KEYS_MAX} entries")
        seen: set[str] = set()
        out: list[dict[str, str]] = []
        for index, item in enumerate(value):
            here = f"{path}[{index}]"
            if not isinstance(item, Mapping):
                fail(here, "must be an object with keyId and publicKey")
            for key in item:
                if key not in SIGNING_KEY_KEYS:
                    fail(f"{here}.{key}", "is not a known key")
            # The desktop reader trims both strings the way JS does.
            key_id = item.get("keyId")
            if isinstance(key_id, str):
                key_id = key_id.strip(JS_TRIM_WHITESPACE)
            if not isinstance(key_id, str) or not SIGNING_KEY_ID_PATTERN.fullmatch(key_id):
                fail(f"{here}.keyId", "must be 1-64 letters, digits, '.', '_' or '-'")
            if key_id in seen:
                fail(f"{here}.keyId", "is a duplicate")
            seen.add(key_id)
            if item.get("alg", "ed25519") != "ed25519":
                fail(f"{here}.alg", 'must be "ed25519"')
            public_key = item.get("publicKey")
            if isinstance(public_key, str):
                public_key = public_key.strip(JS_TRIM_WHITESPACE)
            if not isinstance(public_key, str) or not SIGNING_PUBLIC_KEY_PATTERN.fullmatch(
                public_key
            ):
                fail(f"{here}.publicKey", "must be a base64 32-byte Ed25519 public key")
            out.append({"keyId": key_id, "alg": "ed25519", "publicKey": public_key})
        return out

    def validate_file_access(path: str, value: Any) -> dict[str, list[str]]:
        if not isinstance(value, Mapping):
            fail(path, "must be an object")
        seen_keys: set[str] = set()
        out: dict[str, list[str]] = {}
        for raw_key, raw_list in value.items():
            if not isinstance(raw_key, str) or not raw_key.strip(JS_TRIM_WHITESPACE):
                fail(path, "keys must be nonblank strings")
            key = raw_key.strip(JS_TRIM_WHITESPACE)
            if key in seen_keys:
                fail(f"{path}.{key}", "is a duplicate key after trimming")
            seen_keys.add(key)
            out[key] = validate_ids(f"{path}.{key}", raw_list)
        return out

    def validate_field(path: str, kind: str, value: Any) -> Any:
        if kind == "bool":
            if type(value) is not bool:
                fail(path, "must be a boolean")
            return value
        if kind == "nonblank":
            if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
                fail(path, "must be a nonblank string")
            return value
        if kind == "trimmed_nonblank":
            if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
                fail(path, "must be a nonblank string")
            return value.strip(JS_TRIM_WHITESPACE)
        if kind == "level":
            if value not in EXPERIENCE_LEVELS:
                fail(path, "must be one of: " + ", ".join(EXPERIENCE_LEVELS))
            return value
        if kind == "ids":
            return validate_ids(path, value)
        if kind == "file_access":
            return validate_file_access(path, value)
        if kind == "catalog":
            return validate_catalog(path, value)
        if kind == "origins":
            return validate_origins(path, value)
        if kind == "network_mode":
            if value not in NETWORK_MODES:
                fail(path, "must be one of: " + ", ".join(NETWORK_MODES))
            return value
        if kind == "network_origins":
            return validate_network_origins(path, value)
        if kind == "network_hosts":
            return validate_network_hosts(path, value)
        if kind == "database_hosts":
            return validate_database_hosts(path, value)
        if kind == "ai_providers":
            return validate_ai_providers(path, value)
        if kind == "signing_keys":
            return validate_signing_keys(path, value)
        if kind == "appname":
            if not isinstance(value, str) or not value.strip(JS_TRIM_WHITESPACE):
                fail(path, "must be a nonblank string")
            if len(value) > APP_NAME_MAX:
                fail(path, f"must be at most {APP_NAME_MAX} characters")
            return value
        if not isinstance(value, str):
            fail(path, "must be a string")
        qname = qualified_name(path)
        if kind == "layer_library":
            return check_layer_library_url(
                qname,
                value,
                error_cls=err_type,
                trailing_period=trailing_period,
            )
        if kind == "registry":
            return validate_service_url(
                qname,
                value,
                ("https",),
                ("http",),
                LOOPBACK,
                forbid_whitespace=True,
                validate_port=True,
                error_cls=err_type,
                trailing_period=trailing_period,
            )
        if kind == "share":
            if is_group:
                if value != "off":
                    fail(
                        path,
                        'must be "off" in group deployment policies '
                        "(redirecting shareUrl to another host is not permitted)",
                    )
                return value
            if value != "off":
                validate_service_url(
                    qname,
                    value,
                    ("https",),
                    ("http",),
                    SHARE_LOOPBACK,
                    include_bad_value=True,
                    error_cls=err_type,
                    trailing_period=trailing_period,
                )
                if re.search(r"\s", value):
                    fail(path, "must not contain whitespace")
            return value
        if kind == "collab":
            validate_service_url(
                qname,
                value,
                ("wss",),
                ("ws",),
                LOOPBACK,
                forbid_whitespace=is_group,
                validate_port=is_group,
                include_bad_value=not is_group,
                error_cls=err_type,
                trailing_period=trailing_period,
            )
            if not is_group and re.search(r"\s", value):
                fail(path, "must not contain whitespace")
            return value
        if kind == "geolens":
            if value not in ("off", "same-origin"):
                if not value.startswith(("http://", "https://")):
                    fail(path, 'must be "off", "same-origin", or an http(s):// URL')
                if is_group:
                    validate_service_url(
                        qname,
                        value,
                        ("https",),
                        ("http",),
                        LOOPBACK,
                        forbid_whitespace=True,
                        forbid_query_or_fragment=True,
                        validate_port=True,
                        error_cls=err_type,
                        trailing_period=trailing_period,
                    )
                else:
                    try:
                        parsed = urlsplit(value)
                    except ValueError as error:
                        raise err_type(f"{qname} is not a valid URL.") from error
                    if parsed.query or parsed.fragment:
                        fail(path, "must not include query parameters or a fragment")
                    validate_service_url(
                        qname,
                        value,
                        ("https",),
                        ("http",),
                        LOOPBACK,
                        include_bad_value=True,
                        error_cls=err_type,
                        trailing_period=trailing_period,
                    )
                    if re.search(r"\s", value):
                        fail(path, "must not contain whitespace")
            return value
        if kind == "overpass":
            check_overpass_url(
                qname,
                value,
                reject_container_http=not is_group,
                error_cls=err_type,
                trailing_period=trailing_period,
                validate_port=is_group,
                include_bad_value=not is_group,
            )
            return value
        return value  # pragma: no cover - exhaustive over field kinds

    if not isinstance(doc, dict):
        fail("", "must be a JSON object" if is_group else "must contain a JSON object")
    version = doc.get("version")
    if type(version) is not int or version != DEPLOYMENT_POLICY_VERSION:
        if is_group:
            fail("version", f"must be the integer {DEPLOYMENT_POLICY_VERSION}")
        else:
            fail("", f"version must be the integer {DEPLOYMENT_POLICY_VERSION}")
    for key in doc:
        if key not in ALLOWED_TOP_LEVEL_KEYS:
            fail(key, "is not a known key")
    if "$schema" in doc and not isinstance(doc["$schema"], str):
        fail("$schema", "must be a string")

    out: dict[str, Any] = {"version": DEPLOYMENT_POLICY_VERSION}
    if "capabilities" in doc:
        raw_caps = doc["capabilities"]
        if not isinstance(raw_caps, list):
            fail("capabilities", "must be a list")
        capabilities: list[str] = []
        for index, item in enumerate(raw_caps):
            if not isinstance(item, str) or item not in CAPABILITIES:
                fail(f"capabilities[{index}]", "must be one of: " + ", ".join(CAPABILITIES))
            if item in capabilities:
                fail(f"capabilities[{index}]", "is a duplicate")
            capabilities.append(item)
        out["capabilities"] = capabilities

    for section, kinds in field_kinds.items():
        if section not in doc:
            continue
        body = doc[section]
        if not isinstance(body, dict):
            fail(section, "must be an object")
        for key in body:
            if is_group and section == "plugins" and key == "fileAccess":
                fail(
                    "plugins.fileAccess",
                    "is only allowed in machine-wide desktop deployment.json files "
                    "and cannot be assigned via group deployment policies",
                )
            if key not in kinds:
                fail(f"{section}.{key}", "is not a known key")
        out[section] = {
            key: validate_field(f"{section}.{key}", kind, body[key])
            for key, kind in kinds.items()
            if key in body
        }

    if max_bytes is not None:
        encoded = json.dumps(out, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(encoded) > max_bytes:
            fail("", f"exceeds the {max_bytes}-byte limit")
    return out


def validate_group_deployment_policy(doc: Any) -> dict[str, Any]:
    """Validate a complete ``deployment.json`` v1 policy for group assignment.

    Returns the normalized policy dictionary (with ``$schema`` removed) or raises
    ``GroupPolicyValidationError``. Rejects ``plugins.fileAccess`` because local
    file allowlists are only honoured from machine-wide desktop policy files.
    """
    return validate_deployment_policy(
        doc,
        label="policy",
        mode="group",
        max_bytes=MAX_POLICY_JSON_BYTES,
        error_cls=GroupPolicyValidationError,
    )


if _HAS_SERVER_API_DEPS:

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

        priority: StrictInt | None = Field(
            default=None, ge=MIN_POLICY_PRIORITY, le=MAX_POLICY_PRIORITY
        )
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
                .order_by(
                    GroupDeploymentPolicy.priority.desc(), GroupDeploymentPolicy.group_id.asc()
                )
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
                .order_by(
                    GroupDeploymentPolicy.priority.desc(), GroupDeploymentPolicy.group_id.asc()
                )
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
