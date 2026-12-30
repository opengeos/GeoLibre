"""Build and validate the deployment policy the container serves.

``entrypoint.sh`` runs this module on every boot to write
``/usr/share/nginx/html/deployment.json``: the mounted ``GEOLIBRE_DEPLOYMENT_FILE``
(or an empty ``{"version": 1}``) with environment overrides applied per field. The
schema constants and strict document validator live in the canonical shared module
(``geolibre_server_api/group_policies.py``, shipped beside this file in the
container image) so the container entrypoint and the server-side group policy API
never drift. ``docker/tests/test_deployment_policy.py`` fails when the validator
and ``schema/deployment.schema.json`` drift.

The env validators (``service_url``, ``read_services_file`` and friends) are shared
with the ``geolibre-runtime-config.js`` generation in ``entrypoint.sh``, so the
env var and the policy field can never disagree about what is valid.

The file is public. Never put secrets in it.
"""

import importlib
import importlib.util
import json
import os
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import urlsplit


def _load_policy_core():
    """Load the canonical stdlib-compatible deployment policy validator module."""
    here = Path(__file__).resolve().parent
    candidates = (
        here / "group_policies.py",
        here.parent
        / "backend"
        / "geolibre_server_api"
        / "geolibre_server_api"
        / "group_policies.py",
    )
    for path in candidates:
        if path.is_file():
            spec = importlib.util.spec_from_file_location("_geolibre_policy_core", path)
            if spec is not None and spec.loader is not None:
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
                return module
    return importlib.import_module("geolibre_server_api.group_policies")


_CORE = _load_policy_core()

CAPABILITIES = _CORE.CAPABILITIES
EXPERIENCE_LEVELS = _CORE.EXPERIENCE_LEVELS
SERVICE_KINDS = _CORE.SERVICE_KINDS
APP_NAME_MAX = _CORE.APP_NAME_MAX
CATALOG_ENTRY_KEYS = _CORE.CATALOG_ENTRY_KEYS
SHARE_LOOPBACK = _CORE.SHARE_LOOPBACK
LOOPBACK = _CORE.LOOPBACK
SAFE_INTEGER = _CORE.SAFE_INTEGER
DATABASE_HOST_PATTERN = _CORE.DATABASE_HOST_PATTERN_STR
AI_PROVIDER_IDS = _CORE.AI_PROVIDER_IDS
OVERPASS_URL_PATTERN = _CORE.OVERPASS_URL_PATTERN_STR
NETWORK_MODES = _CORE.NETWORK_MODES
REMOTE_DATASET_HOST_PATTERN = _CORE.REMOTE_DATASET_HOST_PATTERN_STR
JS_TRIM_WHITESPACE = _CORE.JS_TRIM_WHITESPACE
SIGNING_KEY_ID_PATTERN = _CORE.SIGNING_KEY_ID_PATTERN.pattern
SIGNING_PUBLIC_KEY_PATTERN = _CORE.SIGNING_PUBLIC_KEY_PATTERN.pattern
SIGNING_KEYS_MAX = _CORE.SIGNING_KEYS_MAX
SIGNING_KEY_KEYS = _CORE.SIGNING_KEY_KEYS
FIELD_KINDS = _CORE.CONTAINER_FIELD_KINDS
SECTION_KEYS = _CORE.SECTION_KEYS

OVERRIDE_SUFFIX = " (overrides GEOLIBRE_DEPLOYMENT_FILE)"

is_valid_field_value = _CORE.is_valid_field_value
check_service_entry = _CORE.check_service_entry
_loggable = _CORE.redact_url_for_log
_is_origin = _CORE.is_valid_origin


# --- Env validators shared with the runtime-config generation -----------------


def _urlsplit(name, value):
    """urlsplit() that exits with an ERROR instead of raising on a malformed host.

    CPython raises ValueError for unbalanced brackets or a bracketed host that is
    not an IPv6 address, e.g. wss://[::1 or https://[bogus].
    """
    try:
        return urlsplit(value)
    except ValueError as error:
        # The value is left out: it may carry a token in its query string.
        raise SystemExit(f"ERROR: {name} is not a valid URL.") from error


def service_url(name, value, schemes, loopback_schemes, loopback_hosts):
    """Validate a self-hosted service URL, or exit with an explanation."""
    try:
        return _CORE.validate_service_url(
            name,
            value,
            schemes,
            loopback_schemes,
            loopback_hosts,
            include_bad_value=True,
            trailing_period=True,
        )
    except _CORE.PolicyValidationError as error:
        raise SystemExit(f"ERROR: {error}") from error


def _invalid_json_constant(value):
    raise ValueError("non-finite JSON number")


def read_services_file(path):
    """Read and validate a GEOLIBRE_SERVICES_FILE catalog; return its services."""
    try:
        with open(path, encoding="utf-8-sig") as source:
            catalog = json.load(source, parse_constant=_invalid_json_constant)
    except OSError as error:
        raise SystemExit(
            "ERROR: GEOLIBRE_SERVICES_FILE cannot be read. "
            "Check the mounted file path and read permissions."
        ) from error
    except (ValueError, UnicodeError) as error:
        raise SystemExit(
            "ERROR: GEOLIBRE_SERVICES_FILE must contain valid UTF-8 JSON with a services array."
        ) from error
    if not isinstance(catalog, dict) or not isinstance(catalog.get("services"), list):
        raise SystemExit(
            "ERROR: GEOLIBRE_SERVICES_FILE must contain an object with a services array."
        )
    services = []
    service_ids = set()
    for index, entry in enumerate(catalog["services"], start=1):
        prefix = f"ERROR: GEOLIBRE_SERVICES_FILE services entry {index}"

        def problem(kind, key, prefix=prefix):
            messages = {
                "object": " must be an object.",
                "nonblank": f" must have a nonblank string {key}.",
                "duplicate": " has a duplicate trimmed id; give every service a unique stable id.",
                "kind": " kind must be one of: " + ", ".join(SERVICE_KINDS) + ".",
                "category": " category must be a string when present.",
                "fields": " fields must be a nonempty object of strings, booleans, or finite "
                "numbers with integers within the safe-integer range.",
            }
            raise SystemExit(prefix + messages[kind])

        services.append(check_service_entry(entry, service_ids, problem))
    return services


def builtin_services_hidden(raw):
    """True when GEOLIBRE_BUILTIN_SERVICES is "off"; any other nonempty value exits."""
    value = raw.strip().lower()
    if value and value != "off":
        raise SystemExit(
            'ERROR: GEOLIBRE_BUILTIN_SERVICES must be "off" to hide the built-in '
            "starter services, or unset to keep them."
        )
    return value == "off"


def regional_basemaps_disabled(raw):
    """Parse GEOLIBRE_DISABLE_REGIONAL_BASEMAPS.

    Returns True for 1/true (disable the regional basemaps served from mainland
    China), False for 0/false (offer them, overriding the file), and None when
    blank. Any other value exits, so a typo never leaves them silently enabled.
    """
    value = raw.strip().lower()
    if not value:
        return None
    if value in ("1", "true"):
        return True
    if value in ("0", "false"):
        return False
    raise SystemExit("ERROR: GEOLIBRE_DISABLE_REGIONAL_BASEMAPS must be 1/true or 0/false.")


def parse_embed_origins(raw):
    """Parse GEOLIBRE_EMBED_ORIGINS into origins (scheme://netloc, or "*").

    postMessage can only be scoped to an origin, so a path/query/fragment on an
    otherwise valid URL is dropped rather than rejected (matching how the app
    parses the same value). Credentials and other schemes are a mistake worth
    failing the boot for, since they can never match a real host.
    """
    origins = []
    for entry in raw.replace(",", " ").split():
        if entry == "*":
            origins.append(entry)
            continue
        parsed = _urlsplit("GEOLIBRE_EMBED_ORIGINS entry", entry)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.netloc
            or parsed.username
            or parsed.password
        ):
            raise SystemExit(
                f"ERROR: GEOLIBRE_EMBED_ORIGINS entry {_loggable(entry)!r} must be an http(s) "
                "origin such as https://portal.example.com."
            )
        origins.append(f"{parsed.scheme}://{parsed.netloc}")
    # Deduplicated (first seen wins) so the runtime config and deployment.json agree.
    return list(dict.fromkeys(origins))


def _reject_whitespace(name, raw):
    # Whitespace in a path or query is not caught by service_url, which only checks
    # the host. Fail here so the error names the env var, not the generated policy.
    if re.search(r"\s", raw):
        raise SystemExit(f"ERROR: {name} must not contain whitespace.")


def normalize_share_url(raw):
    """Validate a stripped, nonblank GEOLIBRE_SHARE_URL ("off" or an https URL)."""
    if raw.lower() == "off":
        return "off"
    _reject_whitespace("GEOLIBRE_SHARE_URL", raw)
    parsed = _urlsplit("GEOLIBRE_SHARE_URL", raw)
    # A bare "?" or "#" leaves query/fragment empty, but the client still
    # rejects the URL, so check the raw delimiters too.
    if parsed.query or parsed.fragment or "?" in raw or "#" in raw:
        raise SystemExit(
            "ERROR: GEOLIBRE_SHARE_URL must not include query parameters or a fragment."
        )
    return service_url("GEOLIBRE_SHARE_URL", raw, ("https",), ("http",), SHARE_LOOPBACK)


def normalize_collab_url(raw):
    """Validate a stripped, nonblank GEOLIBRE_COLLAB_URL (a wss URL)."""
    _reject_whitespace("GEOLIBRE_COLLAB_URL", raw)
    return service_url("GEOLIBRE_COLLAB_URL", raw, ("wss",), ("ws",), LOOPBACK)


def normalize_geolens_url(raw):
    """Validate a stripped, nonblank GEOLIBRE_GEOLENS_URL."""
    setting = raw.lower()
    if setting in ("off", "same-origin"):
        return setting
    _reject_whitespace("GEOLIBRE_GEOLENS_URL", raw)
    if re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]+)?(?:/.*)?", raw):
        raw = f"https://{raw}"
    parsed = _urlsplit("GEOLIBRE_GEOLENS_URL", raw)
    if parsed.query or parsed.fragment:
        raise SystemExit(
            "ERROR: GEOLIBRE_GEOLENS_URL must not include query parameters or a fragment."
        )
    return service_url("GEOLIBRE_GEOLENS_URL", raw, ("https",), ("http",), LOOPBACK)


def _check_overpass_url(name, value):
    """Apply the Overpass URL rules shared by the env var and the policy field."""
    try:
        return _CORE.check_overpass_url(
            name,
            value,
            reject_container_http=True,
            trailing_period=True,
            include_bad_value=True,
        )
    except _CORE.PolicyValidationError as error:
        raise SystemExit(f"ERROR: {error}") from error


def normalize_overpass_url(raw):
    """Validate a stripped, nonblank GEOLIBRE_OVERPASS_URL."""
    _reject_whitespace("GEOLIBRE_OVERPASS_URL", raw)
    _check_overpass_url("GEOLIBRE_OVERPASS_URL", raw)
    return raw


def normalize_layer_library_url(raw):
    """Validate a stripped, nonblank GEOLIBRE_LAYER_LIBRARY_URL (absolute or app-relative)."""
    try:
        return _CORE.check_layer_library_url("GEOLIBRE_LAYER_LIBRARY_URL", raw)
    except _CORE.PolicyValidationError as error:
        raise SystemExit(f"ERROR: {error}") from error


# --- New env parsers -----------------------------------------------------------


def parse_capabilities_env(raw):
    """Parse GEOLIBRE_CAPABILITIES: comma-separated names, or "none" for no grants."""
    if raw.strip().lower() == "none":
        return []
    capabilities = []
    for token in (part.strip() for part in raw.split(",")):
        if not token:
            continue
        if token not in CAPABILITIES:
            raise SystemExit(
                f"ERROR: GEOLIBRE_CAPABILITIES entry {token!r} is not a capability. "
                "Accepted values: " + ", ".join(CAPABILITIES) + ", or none."
            )
        if token not in capabilities:
            capabilities.append(token)
    if not capabilities:
        raise SystemExit(
            "ERROR: GEOLIBRE_CAPABILITIES must list capabilities (comma-separated) or be none."
        )
    return capabilities


def normalize_app_name(raw):
    """Collapse whitespace and cut to APP_NAME_MAX code points; return (name, truncated)."""
    name = re.sub(r"\s+", " ", raw).strip()
    if len(name) > APP_NAME_MAX:
        return name[:APP_NAME_MAX].rstrip(), True
    return name, False


# --- Strict policy validation --------------------------------------------------


def fail(label, path, problem):
    where = f"{path} " if path else ""
    raise SystemExit(f"ERROR: {label} {where}{problem}.")


def validate_policy(doc, label):
    """Validate a policy document strictly; return it normalized (without $schema)."""
    try:
        return _CORE.validate_deployment_policy(doc, label=label, mode="container")
    except _CORE.PolicyValidationError as error:
        raise SystemExit(f"ERROR: {error}") from error


# --- Building and writing ------------------------------------------------------


def load_policy_file(path):
    try:
        with open(path, encoding="utf-8-sig") as source:
            return json.load(source, parse_constant=_invalid_json_constant)
    except OSError as error:
        raise SystemExit(
            "ERROR: GEOLIBRE_DEPLOYMENT_FILE cannot be read. "
            "Check the mounted file path and read permissions."
        ) from error
    except (ValueError, UnicodeError) as error:
        raise SystemExit(
            "ERROR: GEOLIBRE_DEPLOYMENT_FILE must contain valid UTF-8 JSON."
        ) from error


def build_policy(env: Mapping[str, str]):
    """Return (policy, log lines): the mounted file with env overrides applied."""
    logs = []
    file_path = env.get("GEOLIBRE_DEPLOYMENT_FILE", "").strip()
    if file_path:
        policy = validate_policy(load_policy_file(file_path), "GEOLIBRE_DEPLOYMENT_FILE")
        logs.append(f"Deployment policy: loaded GEOLIBRE_DEPLOYMENT_FILE {file_path}")
    else:
        policy = {"version": 1}

    def override(path, var, value, shown):
        section, _, field = path.partition(".")
        if field:
            existed = field in policy.get(section, {})
            policy.setdefault(section, {})[field] = value
        else:
            existed = section in policy
            policy[section] = value
        logs.append(
            f"Deployment policy: {path} from {var} = {shown}" + (OVERRIDE_SUFFIX if existed else "")
        )

    def get(var):
        return env.get(var, "").strip()

    if get("GEOLIBRE_CAPABILITIES"):
        capabilities = parse_capabilities_env(get("GEOLIBRE_CAPABILITIES"))
        override(
            "capabilities", "GEOLIBRE_CAPABILITIES", capabilities, ",".join(capabilities) or "none"
        )
    if get("GEOLIBRE_SERVICES_FILE"):
        catalog = read_services_file(get("GEOLIBRE_SERVICES_FILE"))
        override("services.catalog", "GEOLIBRE_SERVICES_FILE", catalog, f"{len(catalog)} entries")
    if builtin_services_hidden(get("GEOLIBRE_BUILTIN_SERVICES")):
        override("services.builtins", "GEOLIBRE_BUILTIN_SERVICES", False, "false")
    if get("GEOLIBRE_LAYER_LIBRARY_URL"):
        layer_library_url = normalize_layer_library_url(get("GEOLIBRE_LAYER_LIBRARY_URL"))
        override(
            "layerLibrary.url",
            "GEOLIBRE_LAYER_LIBRARY_URL",
            layer_library_url,
            _loggable(layer_library_url),
        )
    regional_disabled = regional_basemaps_disabled(get("GEOLIBRE_DISABLE_REGIONAL_BASEMAPS"))
    if regional_disabled is not None:
        regional = not regional_disabled
        override(
            "basemaps.regional",
            "GEOLIBRE_DISABLE_REGIONAL_BASEMAPS",
            regional,
            "true" if regional else "false",
        )
    if get("GEOLIBRE_SHARE_URL"):
        value = normalize_share_url(get("GEOLIBRE_SHARE_URL"))
        override("sharing.shareUrl", "GEOLIBRE_SHARE_URL", value, _loggable(value))
    if get("GEOLIBRE_COLLAB_URL"):
        value = normalize_collab_url(get("GEOLIBRE_COLLAB_URL"))
        override("sharing.collabUrl", "GEOLIBRE_COLLAB_URL", value, _loggable(value))
    origins = parse_embed_origins(get("GEOLIBRE_EMBED_ORIGINS"))
    if origins:
        override("sharing.embedOrigins", "GEOLIBRE_EMBED_ORIGINS", origins, ",".join(origins))
    if get("GEOLIBRE_GEOLENS_URL"):
        value = normalize_geolens_url(get("GEOLIBRE_GEOLENS_URL"))
        override("geolens.url", "GEOLIBRE_GEOLENS_URL", value, value)
    if get("GEOLIBRE_OVERPASS_URL"):
        value = normalize_overpass_url(get("GEOLIBRE_OVERPASS_URL"))
        override("osm.overpassUrl", "GEOLIBRE_OVERPASS_URL", value, value)
    if get("GEOLIBRE_APP_NAME"):
        name, truncated = normalize_app_name(get("GEOLIBRE_APP_NAME"))
        shown = name + (f" (truncated to {APP_NAME_MAX} characters)" if truncated else "")
        override("branding.appName", "GEOLIBRE_APP_NAME", name, shown)
    if get("GEOLIBRE_AI_URL"):
        override("ai.enabled", "GEOLIBRE_AI_URL", True, "true")
        if get("GEOLIBRE_AI_MODEL"):
            override(
                "ai.model", "GEOLIBRE_AI_MODEL", get("GEOLIBRE_AI_MODEL"), get("GEOLIBRE_AI_MODEL")
            )

    if policy.get("ai", {}).get("enabled") is True and not get("GEOLIBRE_AI_URL"):
        raise SystemExit(
            "ERROR: GEOLIBRE_DEPLOYMENT_FILE ai.enabled is true, but the AI proxy is not "
            "configured. Set GEOLIBRE_AI_URL=/ai, GEOLIBRE_AI_PROXY_URL and "
            "GEOLIBRE_AI_PROXY_TOKEN, or set ai.enabled to false."
        )
    # Safety net: anything env-derived that the schema would reject fails the boot.
    return validate_policy(policy, "generated deployment.json"), logs


def write_policy(policy, path):
    """Write the policy atomically with mode 0644."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as output:
        output.write(json.dumps(policy, indent=2) + "\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def main(argv):
    if len(argv) != 2:
        print("usage: deployment_policy.py <output-path>", file=sys.stderr)
        return 2
    policy, logs = build_policy(os.environ)
    write_policy(policy, argv[1])
    for line in logs:
        print(line)
    sections = [key for key in policy if key != "version"]
    print(f"Deployment policy: wrote {argv[1]} ({', '.join(sections) or 'no sections'})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
