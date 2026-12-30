"""Generate nginx credential-broker reverse-proxy snippets for the container (#1679).

Self-hosted container operators configure brokered upstream credentials via
``GEOLIBRE_CREDENTIAL_BROKER`` (a JSON array of route objects) or
``GEOLIBRE_CREDENTIAL_BROKER_FILE`` (path to a mounted JSON file). Secrets can
be supplied inline or indirectly via ``credentialEnv`` so the JSON config file
itself can stay non-secret.

Generated files:
  * ``/etc/nginx/geolibre-broker-http.conf``  (included in ``http`` context)
  * ``/etc/nginx/geolibre-broker-proxy.conf`` (included in ``server`` context)

Every route enforces the same non-open-proxy invariants as the Worker and
reference server: HTTPS public upstream host + path prefix, method allowlist,
required origin/referer allowlist, path-traversal guard, stripped client and
upstream credentials, verified upstream TLS, blocked upstream redirects, and
per-route rate limiting.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

DEFAULT_HTTP_CONF = Path("/etc/nginx/geolibre-broker-http.conf")
DEFAULT_PROXY_CONF = Path("/etc/nginx/geolibre-broker-proxy.conf")

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
HEADER_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,63}$")
QUERY_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
ALLOWED_METHODS = frozenset({"GET", "HEAD", "POST"})
FORBIDDEN_HEADERS = frozenset(
    {
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "cookie",
        "origin",
        "referer",
        "te",
        "trailer",
        "upgrade",
        "proxy-authorization",
        "proxy-authenticate",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
    }
)
PRIVATE_SUFFIXES = (".localhost", ".local", ".internal", ".intranet", ".home.arpa")
MAX_RATE_LIMIT_PER_MINUTE = 10_000


def _fail(message: str) -> None:
    raise ValueError(f"ERROR: {message}")


def _is_private_host(hostname: str) -> bool:
    host = hostname.strip().lower().rstrip(".")
    if not host:
        return True
    if host == "localhost" or any(host.endswith(suffix) for suffix in PRIVATE_SUFFIXES):
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host
    return addr.is_multicast or addr.is_reserved or not addr.is_global


def _validate_path(pathname: str) -> str:
    if not pathname.startswith("/"):
        _fail("upstreamBaseUrl path must start with '/'.")
    if not re.fullmatch(r"/[A-Za-z0-9._~!$&'()*+,=:@%/-]*", pathname):
        _fail("upstreamBaseUrl path contains unsupported characters.")
    lower = pathname.lower()
    if (
        "\\" in pathname
        or "\x00" in pathname
        or "\r" in pathname
        or "\n" in pathname
        or "?" in pathname
        or "#" in pathname
        or "%2e" in lower
        or "%2f" in lower
        or "%5c" in lower
        or "%00" in lower
        or "%3f" in lower
        or "%23" in lower
        or any(seg == ".." for seg in pathname.split("/"))
    ):
        _fail("upstreamBaseUrl path contains unsafe characters or traversal.")
    return pathname


_HOSTNAME_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$"
)
_NON_CANONICAL_TLD_RE = re.compile(r"^(?:[0-9]+|0x[0-9a-f]*)$")


def _is_valid_hostname(host: str) -> bool:
    """Return True if *host* is a valid IP address or ASCII DNS hostname."""
    if not host:
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        bare = host[:-1] if host.endswith(".") else host
        if not bare or len(bare) > 253 or not _HOSTNAME_RE.fullmatch(bare):
            return False
        # Reject numeric or hex-like final labels (e.g. 0x7f.1, 127.1, 0177.0.0.1,
        # 2130706433) that resolvers interpret as non-canonical IPv4 literals.
        last_label = bare.rsplit(".", 1)[-1]
        return not _NON_CANONICAL_TLD_RE.fullmatch(last_label)


def _validate_upstream(raw: Any) -> tuple[str, str, str, str, str]:
    """Return ``(exact_url, slash_url, host, host_authority, exact_path)``."""
    if not isinstance(raw, str) or not raw.strip():
        _fail("broker route upstreamBaseUrl must be a non-empty HTTPS URL.")
    try:
        parsed = urlsplit(raw.strip())
        port = parsed.port
    except ValueError:
        _fail(f"broker route upstreamBaseUrl is not a valid URL: {raw!r}.")
    if parsed.scheme != "https":
        _fail(f"broker route upstreamBaseUrl must use https://: {raw!r}.")
    if parsed.username or parsed.password:
        _fail("broker route upstreamBaseUrl must not contain credentials.")
    if port not in (None, 443):
        _fail("broker route upstreamBaseUrl must use the default HTTPS port.")
    if parsed.query or parsed.fragment:
        _fail("broker route upstreamBaseUrl must not include a query string or fragment.")
    host = (parsed.hostname or "").lower()
    if not _is_valid_hostname(host) or _is_private_host(host):
        _fail(f"broker route upstreamBaseUrl must target a public HTTPS host: {raw!r}.")
    exact_path = _validate_path(parsed.path or "/").replace("$", "%24")
    slash_path = exact_path if exact_path.endswith("/") else exact_path + "/"
    host_authority = f"[{host}]" if ":" in host else host
    exact_url = urlunsplit(("https", host_authority, exact_path, "", ""))
    slash_url = urlunsplit(("https", host_authority, slash_path, "", ""))
    return exact_url, slash_url, host, host_authority, exact_path


def _validate_origin(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        _fail("broker route allowedOrigins entries must be non-empty origin strings.")
    value = raw.strip()
    if value.endswith("/"):
        _fail(f"broker route allowedOrigins entry must not have a trailing slash: {raw!r}.")
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        _fail(f"broker route allowedOrigins entry is invalid: {raw!r}.")
    if parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        _fail(f"broker route allowedOrigins entry must be a bare origin: {raw!r}.")
    host = (parsed.hostname or "").lower()
    if not _is_valid_hostname(host):
        _fail(f"broker route allowedOrigins entry is invalid: {raw!r}.")
    if parsed.scheme == "https":
        default_port = 443
    elif parsed.scheme == "http" and host in ("localhost", "127.0.0.1", "::1"):
        default_port = 80
    else:
        _fail(f"broker route allowedOrigins must use https:// (or http://localhost): {raw!r}.")
    host_part = f"[{host}]" if ":" in host else host
    port_part = f":{port}" if port is not None and port != default_port else ""
    return f"{parsed.scheme}://{host_part}{port_part}"


def _escape_nginx_quoted(value: str) -> str:
    """Escape a secret for double-quoted nginx directives without variable expansion."""
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return escaped.replace("$", "${geolibre_broker_dollar}")


def _validate_route(entry: Any, env: dict[str, str], seen_ids: set[str]) -> dict[str, Any]:
    if not isinstance(entry, dict):
        _fail("each GEOLIBRE_CREDENTIAL_BROKER entry must be a JSON object.")

    route_id = entry.get("id")
    if not isinstance(route_id, str) or not ID_RE.fullmatch(route_id):
        _fail(f"broker route id must match [A-Za-z0-9][A-Za-z0-9_-]{{0,63}}: {route_id!r}.")
    if route_id in seen_ids:
        _fail(f"duplicate broker route id: {route_id!r}.")
    seen_ids.add(route_id)

    upstream_exact_url, upstream_slash_url, upstream_host, upstream_authority, upstream_path = (
        _validate_upstream(entry.get("upstreamBaseUrl"))
    )

    auth_type = entry.get("authType")
    if auth_type not in ("header", "query"):
        _fail(f"broker route {route_id!r}: authType must be 'header' or 'query'.")

    auth_name = entry.get("authName")
    if not isinstance(auth_name, str) or not auth_name.strip():
        _fail(f"broker route {route_id!r}: authName is required.")
    auth_name = auth_name.strip()
    if auth_type == "header":
        if not HEADER_NAME_RE.fullmatch(auth_name) or auth_name.lower() in FORBIDDEN_HEADERS:
            _fail(f"broker route {route_id!r}: forbidden or invalid header name {auth_name!r}.")
    else:
        if not QUERY_NAME_RE.fullmatch(auth_name):
            _fail(f"broker route {route_id!r}: invalid query parameter name {auth_name!r}.")

    auth_prefix = entry.get("authPrefix", "")
    if not isinstance(auth_prefix, str) or len(auth_prefix) > 64:
        _fail(f"broker route {route_id!r}: authPrefix must be a string up to 64 characters.")

    has_inline = "credential" in entry and entry["credential"] is not None
    has_env = "credentialEnv" in entry and entry["credentialEnv"] is not None
    if has_inline == has_env:
        _fail(f"broker route {route_id!r}: specify exactly one of 'credential' or 'credentialEnv'.")
    if has_env:
        env_name = entry["credentialEnv"]
        if not isinstance(env_name, str) or not ENV_NAME_RE.fullmatch(env_name):
            _fail(f"broker route {route_id!r}: invalid credentialEnv name {env_name!r}.")
        secret = env.get(env_name, "")
        if not secret:
            _fail(
                f"broker route {route_id!r}: environment variable {env_name!r} is unset or empty."
            )
    else:
        secret = entry["credential"]
        if not isinstance(secret, str) or not secret.strip():
            _fail(f"broker route {route_id!r}: credential must be a non-empty string.")

    for field_name, field_value in (("authPrefix", auth_prefix), ("credential", secret)):
        if any(ch in field_value for ch in ("\r", "\n", "\x00")):
            _fail(f"broker route {route_id!r}: {field_name} must not contain control characters.")
        if auth_type == "header" and (
            not field_value.isascii()
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in field_value)
        ):
            _fail(
                f"broker route {route_id!r}: {field_name} for header auth must be printable ASCII."
            )

    raw_methods = entry.get("allowedMethods", ["GET", "HEAD"])
    if not isinstance(raw_methods, list) or not raw_methods:
        _fail(f"broker route {route_id!r}: allowedMethods must be a non-empty list.")
    methods: list[str] = []
    for method in raw_methods:
        if not isinstance(method, str) or method.upper() not in ALLOWED_METHODS:
            _fail(f"broker route {route_id!r}: unsupported method {method!r}.")
        upper = method.upper()
        if upper not in methods:
            methods.append(upper)

    raw_origins = entry.get("allowedOrigins")
    if not isinstance(raw_origins, list) or not raw_origins:
        _fail(f"broker route {route_id!r}: allowedOrigins must be a non-empty list of origins.")
    origins: list[str] = []
    seen_origins: set[str] = set()
    for item in raw_origins:
        origin = _validate_origin(item)
        if origin not in seen_origins:
            seen_origins.add(origin)
            origins.append(origin)

    rate_limit = entry.get("rateLimitPerMinute", 120)
    if (
        isinstance(rate_limit, bool)
        or not isinstance(rate_limit, int)
        or rate_limit < 1
        or rate_limit > MAX_RATE_LIMIT_PER_MINUTE
    ):
        _fail(
            f"broker route {route_id!r}: rateLimitPerMinute must be between 1 and "
            f"{MAX_RATE_LIMIT_PER_MINUTE}."
        )

    return {
        "id": route_id,
        "upstreamBaseUrl": upstream_exact_url,
        "upstreamSlashUrl": upstream_slash_url,
        "upstreamHost": upstream_host,
        "upstreamAuthority": upstream_authority,
        "upstreamPath": upstream_path,
        "authType": auth_type,
        "authName": auth_name,
        "authPrefix": auth_prefix,
        "secret": secret,
        "credentialEnv": env_name if has_env else None,
        "allowedMethods": methods,
        "allowedOrigins": origins,
        "rateLimitPerMinute": rate_limit,
    }


def load_broker_routes(env: dict[str, str] | None = None) -> list[dict[str, Any]]:
    """Parse and validate broker routes from container environment variables."""
    source_env = os.environ if env is None else env
    raw_inline = source_env.get("GEOLIBRE_CREDENTIAL_BROKER", "").strip()
    raw_file = source_env.get("GEOLIBRE_CREDENTIAL_BROKER_FILE", "").strip()
    if raw_inline and raw_file:
        _fail("set either GEOLIBRE_CREDENTIAL_BROKER or GEOLIBRE_CREDENTIAL_BROKER_FILE, not both.")
    if not raw_inline and not raw_file:
        return []

    if raw_file:
        try:
            text = Path(raw_file).read_text(encoding="utf-8")
        except OSError as exc:
            _fail(f"could not read GEOLIBRE_CREDENTIAL_BROKER_FILE {raw_file!r}: {exc}")
    else:
        text = raw_inline

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        _fail(f"credential broker configuration is not valid JSON: {exc}")

    if not isinstance(parsed, list):
        _fail("credential broker configuration must be a JSON array of route objects.")

    seen_ids: set[str] = set()
    return [_validate_route(entry, source_env, seen_ids) for entry in parsed]


def credential_env_names(routes: list[dict[str, Any]]) -> list[str]:
    """Return sorted unique environment variable names referenced via credentialEnv."""
    return sorted(
        {
            route["credentialEnv"]
            for route in routes
            if isinstance(route.get("credentialEnv"), str) and route["credentialEnv"]
        }
    )


def public_route_manifest(routes: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Return non-secret route metadata safe to publish in runtime config."""
    return [
        {
            "id": route["id"],
            "brokerUrl": f"/broker/{route['id']}",
            "upstreamBaseUrl": route["upstreamBaseUrl"],
        }
        for route in routes
    ]


def generate_nginx_snippets(routes: list[dict[str, Any]]) -> tuple[str, str]:
    """Generate ``(http_conf, server_conf)`` nginx snippets for the broker routes."""
    if not routes:
        return (
            "# Credential broker disabled (GEOLIBRE_CREDENTIAL_BROKER not set).\n",
            (
                "location ^~ /broker/ {\n"
                "    types {}\n"
                "    default_type application/json;\n"
                '    add_header X-GeoLibre-Broker-Status "not-found" always;\n'
                '    return 404 \'{"error":"broker credential not found"}\';\n'
                "}\n"
            ),
        )

    http_lines = [
        "# Credential broker http-context zones and origin maps (generated at boot).",
        "geo $geolibre_broker_dollar {",
        '    default "$";',
        "}",
        "",
        "map $request_uri $geolibre_broker_raw_path {",
        "    default $request_uri;",
        '    "~^([^?]+)\\?" $1;',
        "}",
        "",
        "map $geolibre_broker_raw_path $geolibre_broker_bad_path {",
        "    default 0;",
        '    "~*(\\.\\.|%2e|%2f|%5c|%00|%3f|%23|\\x5c)" 1;',
        "}",
        "",
        "map $http_referer $geolibre_broker_referer_origin {",
        '    default "";',
        '    "~^(https?://[^/]+)" $1;',
        "}",
        "",
        "map $http_origin $geolibre_broker_caller_origin {",
        "    default $http_origin;",
        '    "" $geolibre_broker_referer_origin;',
        "}",
        "",
    ]

    cors_expose = (
        "X-GeoLibre-Broker-Status, X-GeoLibre-Broker-Remaining, Retry-After, "
        "Content-Range, Content-Length, ETag"
    )
    server_lines = [
        "# Credential broker server-context proxy locations (generated at boot).",
        "location @geolibre_broker_rate_limited {",
        "    types {}",
        "    default_type application/json;",
        '    add_header Vary "Origin" always;',
        "    add_header Access-Control-Allow-Origin $geolibre_broker_cors_origin always;",
        f'    add_header Access-Control-Expose-Headers "{cors_expose}" always;',
        '    add_header X-GeoLibre-Broker-Status "rate-limited" always;',
        '    add_header Retry-After "60" always;',
        '    add_header Cache-Control "no-store" always;',
        '    add_header X-Content-Type-Options "nosniff" always;',
        '    return 429 \'{"error":"broker rate limit exceeded","code":"rate_limited"}\';',
        "}",
        "",
        "location @geolibre_broker_redirect_blocked {",
        "    types {}",
        "    default_type application/json;",
        '    add_header Vary "Origin" always;',
        "    add_header Access-Control-Allow-Origin $geolibre_broker_cors_origin always;",
        f'    add_header Access-Control-Expose-Headers "{cors_expose}" always;',
        '    add_header X-GeoLibre-Broker-Status "redirect-blocked" always;',
        '    add_header Cache-Control "no-store" always;',
        '    add_header X-Content-Type-Options "nosniff" always;',
        '    return 502 \'{"error":"upstream redirect blocked by broker policy"}\';',
        "}",
        "",
    ]

    for index, route in enumerate(routes):
        route_id = route["id"]
        zone_name = f"geolibre_broker_{index}"
        origin_var = f"$geolibre_broker_origin_ok_{index}"
        rate = route["rateLimitPerMinute"]
        burst = max(5, min(60, rate // 2))

        http_lines.append(f"limit_req_zone $binary_remote_addr zone={zone_name}:2m rate={rate}r/m;")
        http_lines.append(f"map $geolibre_broker_caller_origin {origin_var} {{")
        http_lines.append("    default 0;")
        for origin in route["allowedOrigins"]:
            http_lines.append(f'    "{origin}" 1;')
        http_lines.append("}")
        http_lines.append("")

        methods_directive = " ".join(["OPTIONS", *route["allowedMethods"]])
        cors_methods = ", ".join(["OPTIONS", *route["allowedMethods"]])
        head_guard_lines: list[str] = []
        if "HEAD" not in route["allowedMethods"]:
            head_guard_lines = [
                "    if ($request_method = HEAD) {",
                '        add_header Vary "Origin" always;',
                (
                    "        add_header Access-Control-Allow-Origin "
                    "$geolibre_broker_cors_origin always;"
                ),
                f'        add_header Access-Control-Expose-Headers "{cors_expose}" always;',
                '        add_header X-GeoLibre-Broker-Status "method-denied" always;',
                '        return 405 \'{"error":"method not allowed by broker policy"}\';',
                "    }",
            ]
        host = route["upstreamHost"]
        host_authority = route["upstreamAuthority"]
        upstream_exact_url = route["upstreamBaseUrl"]
        upstream_slash_url = route["upstreamSlashUrl"]
        header_auth_lines: list[str] = []
        query_auth_lines: list[str] = []

        if route["authType"] == "header":
            escaped = _escape_nginx_quoted(f"{route['authPrefix']}{route['secret']}")
            header_auth_lines.append(f'    proxy_set_header {route["authName"]} "{escaped}";')
        else:
            param = route["authName"]
            encoded_val = quote(f"{route['authPrefix']}{route['secret']}", safe="")
            # Refuse client-supplied auth params or percent-encoded query parameter names
            # (prevents duplicate-param smuggling such as ?k%65y=other).
            escaped_param = re.escape(param)
            query_guard_re = f"(?:^|&)(?:{escaped_param}|[^&=]*%[0-9a-f]{{2}}[^&=]*)="
            query_auth_lines.extend(
                [
                    f'    if ($args ~* "{query_guard_re}") {{',
                    '        add_header Vary "Origin" always;',
                    (
                        "        add_header Access-Control-Allow-Origin "
                        "$geolibre_broker_cors_origin always;"
                    ),
                    f'        add_header Access-Control-Expose-Headers "{cors_expose}" always;',
                    '        add_header X-GeoLibre-Broker-Status "bad-request" always;',
                    (
                        "        return 400 "
                        '\'{"error":"broker auth parameter is managed server-side"}\';'
                    ),
                    "    }",
                    f'    if ($args != "") {{ set $args "$args&{param}={encoded_val}"; }}',
                    f'    if ($args = "") {{ set $args "{param}={encoded_val}"; }}',
                ]
            )

        origin_guard_lines = [
            '    set $geolibre_broker_cors_origin "";',
            f"    if ({origin_var} = 0) {{",
            '        add_header X-GeoLibre-Broker-Status "origin-denied" always;',
            '        return 403 \'{"error":"origin not allowed by broker policy"}\';',
            "    }",
            "    set $geolibre_broker_cors_origin $geolibre_broker_caller_origin;",
            "    if ($request_method = OPTIONS) {",
            '        add_header Vary "Origin" always;',
            "        add_header Access-Control-Allow-Origin $geolibre_broker_cors_origin always;",
            f'        add_header Access-Control-Allow-Methods "{cors_methods}" always;',
            (
                "        add_header Access-Control-Allow-Headers "
                '"Range, Accept, Content-Type, If-None-Match, If-Modified-Since" always;'
            ),
            '        add_header Access-Control-Max-Age "86400" always;',
            "        return 204;",
            "    }",
        ]

        def _location_block(location_expr: str, proxy_target: str) -> list[str]:
            return [
                f"location {location_expr} {{",
                "    default_type application/json;",
                "    if ($geolibre_broker_bad_path = 1) {",
                '        add_header X-GeoLibre-Broker-Status "bad-request" always;',
                '        return 400 \'{"error":"invalid broker request path"}\';',
                "    }",
                *origin_guard_lines,
                *head_guard_lines,
                f"    limit_except {methods_directive} {{",
                "        deny all;",
                "    }",
                f"    limit_req zone={zone_name} burst={burst} nodelay;",
                "    limit_req_status 429;",
                "    error_page 429 = @geolibre_broker_rate_limited;",
                "    error_page 301 302 303 307 308 = @geolibre_broker_redirect_blocked;",
                *query_auth_lines,
                f"    proxy_pass {proxy_target};",
                "    proxy_http_version 1.1;",
                "    proxy_ssl_server_name on;",
                f"    proxy_ssl_name {host};",
                "    proxy_ssl_verify on;",
                "    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;",
                "    proxy_ssl_verify_depth 3;",
                f"    proxy_set_header Host {host_authority};",
                '    proxy_set_header Authorization "";',
                '    proxy_set_header Cookie "";',
                '    proxy_set_header Origin "";',
                '    proxy_set_header Referer "";',
                '    proxy_set_header X-Api-Key "";',
                '    proxy_set_header X-Forwarded-For "";',
                *header_auth_lines,
                "    proxy_redirect off;",
                "    proxy_intercept_errors on;",
                "    proxy_hide_header Set-Cookie;",
                "    proxy_hide_header WWW-Authenticate;",
                "    proxy_hide_header Proxy-Authenticate;",
                "    proxy_hide_header Cache-Control;",
                "    proxy_hide_header X-GeoLibre-Broker-Status;",
                "    proxy_hide_header Content-Security-Policy;",
                "    proxy_hide_header X-Content-Type-Options;",
                "    proxy_hide_header Access-Control-Allow-Origin;",
                "    proxy_hide_header Access-Control-Allow-Credentials;",
                "    proxy_hide_header Access-Control-Allow-Methods;",
                "    proxy_hide_header Access-Control-Allow-Headers;",
                "    proxy_hide_header Access-Control-Expose-Headers;",
                "    proxy_hide_header Vary;",
                '    add_header Vary "Origin" always;',
                "    add_header Access-Control-Allow-Origin $geolibre_broker_caller_origin always;",
                (
                    "    add_header Access-Control-Expose-Headers "
                    '"X-GeoLibre-Broker-Status, X-GeoLibre-Broker-Remaining, Retry-After, '
                    'Content-Range, Content-Length, ETag" always;'
                ),
                '    add_header Cache-Control "private, no-store" always;',
                '    add_header X-Content-Type-Options "nosniff" always;',
                '    add_header Content-Security-Policy "sandbox" always;',
                "    proxy_connect_timeout 10s;",
                "    proxy_read_timeout 60s;",
                "}",
                "",
            ]

        server_lines.extend(_location_block(f"= /broker/{route_id}", upstream_exact_url))
        server_lines.extend(_location_block(f"^~ /broker/{route_id}/", upstream_slash_url))

    server_lines.extend(
        [
            "location ^~ /broker/ {",
            "    types {}",
            "    default_type application/json;",
            '    add_header X-GeoLibre-Broker-Status "not-found" always;',
            '    return 404 \'{"error":"broker credential not found"}\';',
            "}",
            "",
        ]
    )

    return "\n".join(http_lines) + "\n", "\n".join(server_lines) + "\n"


def _write_restricted_text(path: Path, text: str, mode: int = 0o640) -> None:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def write_broker_configs(
    http_conf: Path = DEFAULT_HTTP_CONF,
    proxy_conf: Path = DEFAULT_PROXY_CONF,
    env: dict[str, str] | None = None,
) -> list[dict[str, str]]:
    """Load, validate, and write the nginx credential broker configs."""
    routes = load_broker_routes(env)
    http_text, server_text = generate_nginx_snippets(routes)
    _write_restricted_text(http_conf, http_text)
    _write_restricted_text(proxy_conf, server_text)
    return public_route_manifest(routes)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--print-credential-envs"]:
        try:
            routes = load_broker_routes()
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        for env_name in credential_env_names(routes):
            print(env_name)
        return 0
    if args:
        print(f"ERROR: unsupported arguments: {' '.join(args)}", file=sys.stderr)
        return 2
    try:
        manifest = write_broker_configs()
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if manifest:
        ids = ", ".join(entry["id"] for entry in manifest)
        print(f"Credential broker enabled for route(s): {ids}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
