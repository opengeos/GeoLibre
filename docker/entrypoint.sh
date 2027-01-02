#!/bin/sh
# Start the optional Python sidecar in the background, then run nginx in the
# foreground as PID 1. If nginx exits the container stops; if the sidecar dies
# the static app keeps serving (conversion/Whitebox features report
# unavailable until the container is restarted).
set -e

# Per-container shared secret the sidecar requires on every request (see the
# require_sidecar_token middleware). nginx forwards it on /sidecar/ proxied
# requests and uvicorn enforces it, so the loopback sidecar cannot be driven by
# anything other than the trusted proxy even if its port is ever exposed.
# Honour an operator-provided value; otherwise mint a random one.
GEOLIBRE_SIDECAR_TOKEN="${GEOLIBRE_SIDECAR_TOKEN:-$(python -c 'import secrets; print(secrets.token_hex(16))')}"
export GEOLIBRE_SIDECAR_TOKEN

# The token is embedded in a double-quoted nginx header value, so reject any
# character that could break the config (quotes, backslashes, whitespace, &).
# The auto-generated hex always passes; an operator override must be URL-safe.
case "$GEOLIBRE_SIDECAR_TOKEN" in
  "" | *[!A-Za-z0-9._-]*)
    echo "GEOLIBRE_SIDECAR_TOKEN must be non-empty and contain only [A-Za-z0-9._-]" >&2
    exit 1
    ;;
esac

# deployment.json (issue #2783): GEOLIBRE_DEPLOYMENT_FILE plus per-field env
# overrides, strictly validated and rewritten on every boot. Runs before the AI
# block below so it sees the raw GEOLIBRE_AI_MODEL, not the exported default.
# set -e stops the boot on an invalid file, so nginx never starts with a bad
# policy. See docs/deployment-policy.md.
python /usr/local/lib/geolibre/deployment_policy.py /usr/share/nginx/html/deployment.json

# Generate capability guards from the final validated policy, not raw env.
SIDECAR_DECISION=$(python /usr/local/lib/geolibre/sidecar_policy.py /usr/share/nginx/html/deployment.json)
case "$SIDECAR_DECISION" in
  SIDECAR_START=0) SIDECAR_START=0 ;;
  SIDECAR_START=1) SIDECAR_START=1 ;;
  *) echo "ERROR: Invalid sidecar policy decision." >&2; exit 1 ;;
esac
AI_ENABLED=$(python -c 'import json; print(int(json.load(open("/usr/share/nginx/html/deployment.json")).get("ai", {}).get("enabled") is True))')

# Behind a fronting TLS proxy $remote_addr is that proxy, which would collapse
# every user into a single rate-limit bucket across /broker/, /sidecar/, /ai/,
# and access logs. Parse GEOLIBRE_TRUSTED_PROXIES unconditionally (even when AI
# is disabled) and write a server-level snippet included by nginx.conf. Trust
# X-Forwarded-For only from explicitly listed proxy CIDRs; unset means trust
# nobody. Each entry is parsed as a network before it reaches the config, so
# nothing else can be smuggled into the generated directives.
python -c '
import ipaddress
import os

trusted = []
for entry in os.environ.get("GEOLIBRE_TRUSTED_PROXIES", "").split(","):
    entry = entry.strip()
    if not entry:
        continue
    try:
        trusted.append(str(ipaddress.ip_network(entry, strict=False)))
    except ValueError:
        raise SystemExit(
            f"ERROR: GEOLIBRE_TRUSTED_PROXIES entry {entry!r} is not an IP address or CIDR."
        )

if trusted:
    lines = [f"set_real_ip_from {entry};" for entry in trusted]
    lines.append("real_ip_header X-Forwarded-For;")
    lines.append("real_ip_recursive on;")
    content = "\n".join(lines) + "\n"
else:
    content = "# Trusted proxy real-IP disabled (GEOLIBRE_TRUSTED_PROXIES not set).\n"

fd = os.open("/etc/nginx/geolibre-real-ip.conf", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
try:
    os.fchmod(fd, 0o644)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)
except Exception:
    try:
        os.close(fd)
    except OSError:
        pass
    raise
'

# Optional AI proxy. All three values are required together so merely setting a
# model never embeds or enables ai.geolibre.app. GEOLIBRE_AI_URL is deliberately
# restricted to the same-origin /ai route; the remote Worker URL and instance
# token remain server-side in nginx.
AI_PROXY_CONF=/etc/nginx/geolibre-ai-proxy.conf
if [ "$AI_ENABLED" = "1" ]; then
  if [ -z "${GEOLIBRE_AI_URL:-}" ] || [ -z "${GEOLIBRE_AI_PROXY_URL:-}" ] || [ -z "${GEOLIBRE_AI_PROXY_TOKEN:-}" ]; then
    echo "ERROR: GEOLIBRE_AI_URL, GEOLIBRE_AI_PROXY_URL, and GEOLIBRE_AI_PROXY_TOKEN must be set together." >&2
    exit 1
  fi
  case "$GEOLIBRE_AI_URL" in
    /ai|/ai/) GEOLIBRE_AI_URL=/ai ;;
    *)
      echo "ERROR: Docker GEOLIBRE_AI_URL must be the same-origin path /ai." >&2
      exit 1
      ;;
  esac
  case "$GEOLIBRE_AI_PROXY_TOKEN" in
    "" | *[!A-Za-z0-9._-]*)
      echo "ERROR: GEOLIBRE_AI_PROXY_TOKEN must contain only [A-Za-z0-9._-]." >&2
      exit 1
      ;;
  esac
  export GEOLIBRE_AI_URL
  export GEOLIBRE_AI_MODEL="${GEOLIBRE_AI_MODEL:-openai/gpt-5.6-luna}"

  GEOLIBRE_AI_PROXY_URL="$GEOLIBRE_AI_PROXY_URL" \
    GEOLIBRE_AI_PROXY_TOKEN="$GEOLIBRE_AI_PROXY_TOKEN" \
    python -c '
import ipaddress
import os
import re
from urllib.parse import urlsplit

_HOST_LABEL_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$"
)
_NON_CANONICAL_TLD_RE = re.compile(r"^(?:[0-9]+|0x[0-9a-f]*)$")


def _is_valid_hostname(host: str) -> bool:
    if not host:
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        bare = host[:-1] if host.endswith(".") else host
        if not bare or len(bare) > 253 or not _HOST_LABEL_RE.fullmatch(bare):
            return False
        last_label = bare.rsplit(".", 1)[-1]
        return not _NON_CANONICAL_TLD_RE.fullmatch(last_label)


upstream = os.environ["GEOLIBRE_AI_PROXY_URL"].rstrip("/")
parsed = urlsplit(upstream)
try:
    port = parsed.port
except ValueError:
    raise SystemExit("ERROR: GEOLIBRE_AI_PROXY_URL has an invalid port.")
host = (parsed.hostname or "").lower()
if (
    parsed.scheme != "https"
    or not _is_valid_hostname(host)
    or parsed.username
    or parsed.password
    or parsed.path not in ("", "/")
    or parsed.query
    or parsed.fragment
):
    raise SystemExit(
        "ERROR: GEOLIBRE_AI_PROXY_URL must be an HTTPS origin without credentials, path, query, or fragment."
    )

# urlsplit strips the brackets from an IPv6 literal; Host and SNI need them back
# or the generated header is ambiguous and nginx rejects the config.
authority = f"[{host}]" if ":" in host else host
host_header = authority if port is None else f"{authority}:{port}"
normalized_upstream = f"https://{host_header}"

token = os.environ["GEOLIBRE_AI_PROXY_TOKEN"]
config = f"""
location ^~ /ai/ {{
    default_type application/json;
    if ($geolibre_csrf_blocked = 1) {{
        return 403 \x27{{"detail":"Cross-site request blocked"}}\x27;
    }}
    client_max_body_size 10m;
    proxy_pass {normalized_upstream}/;
    proxy_http_version 1.1;
    proxy_ssl_server_name on;
    proxy_ssl_name {host};
    proxy_ssl_verify on;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
    proxy_ssl_verify_depth 3;
    proxy_set_header Host {host_header};
    proxy_set_header Authorization "";
    proxy_set_header Origin "";
    proxy_set_header X-GeoLibre-Instance-Token "{token}";
    proxy_set_header X-GeoLibre-Client-IP $remote_addr;
    proxy_set_header X-Forwarded-For "";
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
}}
"""
fd = os.open("/etc/nginx/geolibre-ai-proxy.conf", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
try:
    os.fchmod(fd, 0o640)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(config)
except Exception:
    try:
        os.close(fd)
    except OSError:
        pass
    raise
'
  echo "Authenticated AI proxy enabled at /ai."
else
  cat > "$AI_PROXY_CONF" <<'EOF'
location = /ai {
    types {}
    default_type application/json;
    return 403 '{"detail":"AI disabled by deployment policy"}';
}
location ^~ /ai/ {
    types {}
    default_type application/json;
    return 403 '{"detail":"AI disabled by deployment policy"}';
}
EOF
fi

# Optional self-hosted credential broker routes (/broker/<id>/..., issue #1679).
# Generates nginx rate-limit zones, origin guards, and reverse-proxy blocks with
# credentials injected server-side. set -e stops boot on any invalid route.
python /usr/local/lib/geolibre/credential_broker.py
chmod 640 /etc/nginx/geolibre-broker-http.conf /etc/nginx/geolibre-broker-proxy.conf

# Runtime config the app reads at load (index.html pulls it in before the
# bundle). Written on every boot, after the optional blocks above have exported
# their values, so toggling any of these env vars across restarts takes effect.
# Python JSON-encodes the values, so nothing an operator passes can break out of
# the generated script.
python -c '
import base64
import json
import os
import re
import sys

# The env validators live next to the policy builder so GEOLIBRE_* variables and
# the matching deployment.json fields cannot disagree about what is valid.
sys.path.insert(0, "/usr/local/lib/geolibre")
from credential_broker import load_broker_routes, public_route_manifest
from deployment_policy import (
    builtin_services_hidden,
    normalize_collab_url,
    normalize_geolens_url,
    normalize_share_url,
    parse_capabilities_env,
    parse_embed_origins,
    read_services_file,
    regional_basemaps_disabled,
    service_url,
)

deployment = {}
# Values published as bare globals rather than inside __GEOLIBRE_DEPLOYMENT_ENV__.
# That object is a GeoLibre convention (see deployment-env.ts); a plugin from
# outside this repo answers to its own contract, and some of them read a plain
# global. Keys here are literals from this file, never operator input, so they
# cannot inject anything into the generated script.
browser_globals = {}
if os.environ.get("GEOLIBRE_AI_URL"):
    deployment["VITE_GEOLIBRE_AI_URL"] = os.environ["GEOLIBRE_AI_URL"]
    deployment["VITE_GEOLIBRE_AI_MODEL"] = os.environ["GEOLIBRE_AI_MODEL"]

# Publish non-secret broker route references (/broker/<id>) when configured.
broker_manifest = public_route_manifest(load_broker_routes())
if broker_manifest:
    deployment["VITE_GEOLIBRE_BROKER_ROUTES"] = json.dumps(
        broker_manifest, separators=(",", ":"), allow_nan=False
    )

# Optional deployment service catalog. Read the mounted file on every startup;
# only the catalog fields are public, never the file path or other keys.
services_file = os.environ.get("GEOLIBRE_SERVICES_FILE", "")
if services_file:
    deployment["VITE_GEOLIBRE_SERVICES"] = json.dumps(
        {"services": read_services_file(services_file)}, separators=(",", ":"), allow_nan=False
    )

# Optional hide of the built-in starter service library: with
# GEOLIBRE_BUILTIN_SERVICES=off the Browser and the service pickers show the
# configured catalog and personal entries only, so an entirely org-curated
# deployment never offers the built-in presets. Any other nonempty value fails
# the boot rather than silently keeping the built-ins (same discipline as
# GEOLIBRE_SERVICES_FILE).
if builtin_services_hidden(os.environ.get("GEOLIBRE_BUILTIN_SERVICES", "")):
    deployment["VITE_GEOLIBRE_BUILTIN_SERVICES"] = "off"

# Optional switch for the regional basemaps (Amap, Tencent), whose tiles are
# served from mainland China. 1/true hides them in the basemap pickers and makes
# a project that names one open on the default basemap; 0/false offers them even
# when the image was built with them disabled. Any other value fails the boot.
regional_disabled = regional_basemaps_disabled(
    os.environ.get("GEOLIBRE_DISABLE_REGIONAL_BASEMAPS", "")
)
if regional_disabled is not None:
    deployment["VITE_GEOLIBRE_DISABLE_REGIONAL_BASEMAPS"] = "1" if regional_disabled else "0"

# Optional Clerk sign-in gate. The publishable key is intentionally public and
# is all the browser needs; Clerk secrets never enter the image or runtime
# config. A publishable key is `pk_test_`/`pk_live_` + base64url of the Frontend
# API hostname with a trailing "$" delimiter, so check the whole shape now: the
# prefix rejects a secret key pasted into this variable (which would otherwise be
# published to every visitor in the runtime config), and decoding the hostname
# makes an invalid key fail at container startup instead of leaving a blank
# login page.
clerk_key = os.environ.get("GEOLIBRE_CLERK_PUBLISHABLE_KEY", "").strip()
if clerk_key:
    if not clerk_key.startswith(("pk_test_", "pk_live_")):
        raise SystemExit(
            "ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY must be a Clerk publishable key (pk_test_... or pk_live_...)."
        )
    try:
        encoded = clerk_key.split("_", 2)[2]
        encoded += "=" * (-len(encoded) % 4)
        # validate=True so stray characters are an error rather than silently
        # discarded, which would decode a malformed key into a plausible host.
        clerk_fapi = base64.b64decode(encoded, altchars="-_", validate=True).decode()
    except (IndexError, ValueError, UnicodeDecodeError) as error:
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY is invalid.") from error
    if not clerk_fapi.endswith("$"):
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY is invalid.")
    clerk_fapi = clerk_fapi[:-1]
    if not re.fullmatch(r"[A-Za-z0-9.-]+", clerk_fapi) or "." not in clerk_fapi:
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY contains an invalid Frontend API host.")
    deployment["VITE_GEOLIBRE_CLERK_PUBLISHABLE_KEY"] = clerk_key

# Optional waitlist screen, for a Clerk instance whose sign-up mode is
# "Waitlist": visitors request access and an admin approves each one from the
# Clerk Dashboard. Off by default, because on a "Restricted" (invite-only)
# instance the form would take submissions nobody can approve.
clerk_waitlist = os.environ.get("GEOLIBRE_CLERK_WAITLIST", "").strip().lower()
if clerk_waitlist in ("1", "true"):
    # Refuse rather than ignore: an operator who set this expects visitors to be
    # able to request access, and silently serving a public app instead would be
    # the opposite of what they asked for.
    if not clerk_key:
        raise SystemExit(
            "ERROR: GEOLIBRE_CLERK_WAITLIST needs GEOLIBRE_CLERK_PUBLISHABLE_KEY; the waitlist is part of the Clerk sign-in gate."
        )
    deployment["VITE_GEOLIBRE_CLERK_WAITLIST"] = "1"
elif clerk_waitlist not in ("", "0", "false"):
    raise SystemExit("ERROR: GEOLIBRE_CLERK_WAITLIST must be 1/true or 0/false.")

# Optional Auth0 sign-in gate, the alternative to Clerk above. Both values are
# public by design (they end up in the runtime config every visitor downloads);
# an Auth0 client *secret* is not used by a single-page application and must
# never be passed here. The pair is validated together so a half configuration
# fails at container startup rather than silently serving an ungated app.
auth0_domain = os.environ.get("GEOLIBRE_AUTH0_DOMAIN", "").strip()
auth0_client_id = os.environ.get("GEOLIBRE_AUTH0_CLIENT_ID", "").strip()
if auth0_domain or auth0_client_id:
    if clerk_key:
        raise SystemExit(
            "ERROR: configure either Clerk or Auth0, not both. Unset "
            "GEOLIBRE_CLERK_PUBLISHABLE_KEY or the GEOLIBRE_AUTH0_* variables."
        )
    if not auth0_domain or not auth0_client_id:
        raise SystemExit(
            "ERROR: GEOLIBRE_AUTH0_DOMAIN and GEOLIBRE_AUTH0_CLIENT_ID must be set together."
        )
    # The dashboard shows the domain without a scheme, but "https://tenant..."
    # is the natural thing to paste; the SDK builds its URLs by concatenation,
    # so a scheme left in place yields https://https://... and a login that
    # fails with no useful error. Normalize here and reject anything that is not
    # a plain hostname (a port, credentials, a path).
    auth0_host = re.sub(r"^https?://", "", auth0_domain, flags=re.IGNORECASE).split("/")[0].lower()
    if not re.fullmatch(r"[a-z0-9.-]+", auth0_host) or "." not in auth0_host:
        raise SystemExit(
            "ERROR: GEOLIBRE_AUTH0_DOMAIN must be a tenant hostname such as example.us.auth0.com."
        )
    # Auth0 issues base62 client IDs, so anything else is a paste error.
    if not re.fullmatch(r"[A-Za-z0-9_-]+", auth0_client_id):
        raise SystemExit("ERROR: GEOLIBRE_AUTH0_CLIENT_ID is not a valid Auth0 client ID.")
    deployment["VITE_GEOLIBRE_AUTH0_DOMAIN"] = auth0_host
    deployment["VITE_GEOLIBRE_AUTH0_CLIENT_ID"] = auth0_client_id

# Origins allowed to drive a framed app over the embed postMessage API. Unset
# means the API stays off, so a public deployment can never be driven by the
# page that frames it. "*" allows any origin: private networks only.
origins = parse_embed_origins(os.environ.get("GEOLIBRE_EMBED_ORIGINS", ""))
if origins:
    deployment["VITE_GEOLIBRE_EMBED_ORIGINS"] = ",".join(origins)

# The externally loaded NASA OPERA plugin can share the authenticated /ai route
# when the managed Worker exposes a search route. Operators using a separate
# news Worker can override this with its public HTTPS URL. Only the endpoint
# reaches the browser; the search keys remain Worker secrets.
#
# Either way the published value is the proxy *base* the plugin appends its own
# search path to -- /search for the GPT-native route, /tavily for the
# Tavily-only one -- which is why the same-origin fallback is "/ai" and not
# "/ai/search". That fallback needs no service_url() check: the shell block above
# already pins GEOLIBRE_AI_URL to exactly "/ai" and exits otherwise, and
# service_url() would in fact reject a bare path, having no scheme or netloc.
news_url = os.environ.get("GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT", "").strip()
if news_url:
    # rstrip the trailing slash the way GEOLIBRE_AI_PROXY_URL is handled above. A
    # base ending in "/" would become ".../search" with a doubled slash under a
    # plain string join, and the plugin doing that join is out of this repo, so
    # this is the only place that can rule it out. Stripping before service_url()
    # keeps a slashes-only value an error rather than silently unsetting it.
    news_endpoint = service_url(
        "GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT",
        news_url.rstrip("/"),
        ("https",),
        ("http",),
        ("localhost", "127.0.0.1", "::1"),
    )
elif os.environ.get("GEOLIBRE_AI_URL"):
    news_endpoint = os.environ["GEOLIBRE_AI_URL"]
else:
    news_endpoint = ""
if news_endpoint:
    # A TOP-LEVEL global, not a key in the deployment env object, because the
    # reader is a plugin loaded from outside this repo and its contract is its
    # own. geolibre-nasa-opera resolves this in src/lib/opera/news.ts as
    # globalThis[GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT], falling back to its own
    # build-time VITE_NEWS_PROXY_ENDPOINT; across the whole history of that repo it has
    # never read window.__GEOLIBRE_DEPLOYMENT_ENV__ for this value. Publishing it
    # only inside that object, as this block did before, therefore configured
    # nothing: the plugin looked for a global that was not there, found nothing,
    # and reported the news proxy as unconfigured.
    #
    # No apostrophes below: this whole program is one single-quoted `python -c`
    # argument, and a literal apostrophe in a comment ends it just as surely as one
    # in code (see the allowed_hosts note in service_url above).
    browser_globals["GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT"] = news_endpoint


# Project sharing server. Unset means the public hosted service; "off" removes
# Share and the Project Gallery from the UI entirely.
share_url = os.environ.get("GEOLIBRE_SHARE_URL", "").strip()
if share_url:
    deployment["VITE_GEOLIBRE_SHARE_URL"] = normalize_share_url(share_url)

# Default project storage backend ("local" or "server"). Default is "local" (unset).
# "server" routes Save and Save As to the configured projects server.
project_storage = os.environ.get("GEOLIBRE_PROJECT_STORAGE", "").strip().lower()
if project_storage:
    if project_storage not in ("local", "server"):
        raise SystemExit("ERROR: GEOLIBRE_PROJECT_STORAGE must be local or server.")
    if project_storage == "server":
        if not share_url:
            raise SystemExit(
                "ERROR: GEOLIBRE_PROJECT_STORAGE=server requires GEOLIBRE_SHARE_URL to be set."
            )
        if share_url.lower() == "off":
            raise SystemExit(
                "ERROR: GEOLIBRE_PROJECT_STORAGE=server cannot be used with GEOLIBRE_SHARE_URL=off."
            )
    deployment["VITE_GEOLIBRE_PROJECT_STORAGE"] = project_storage

# Display name for the app chrome (toolbar label, browser tab). Unset keeps
# "GeoLibre". It is rendered as text, never markup, and json.dump below escapes
# it for the generated script, so no further validation is needed here.
app_name = os.environ.get("GEOLIBRE_APP_NAME", "").strip()
if app_name:
    deployment["VITE_GEOLIBRE_APP_NAME"] = app_name

# Live collaboration relay. Unset leaves collaboration dark.
collab_url = os.environ.get("GEOLIBRE_COLLAB_URL", "").strip()
if collab_url:
    deployment["VITE_GEOLIBRE_COLLAB_URL"] = normalize_collab_url(collab_url)

# Default GeoLens catalog. Unset lets the plugin try the browser origin, which
# is the zero-config path when GeoLibre and GeoLens share a reverse proxy.
geolens_url = os.environ.get("GEOLIBRE_GEOLENS_URL", "").strip()
if geolens_url:
    deployment["VITE_GEOLENS_DEFAULT_URL"] = normalize_geolens_url(geolens_url)

# Overpass API endpoint for the OSM downloader. Unset keeps the public GeoLibre
# relay; set it to keep area-of-interest queries on an instance you trust. Read
# from the generated deployment.json, which already applied GEOLIBRE_OVERPASS_URL
# over the mounted file and validated both, so an endpoint set in either place
# also rides in this synchronous config and survives a blocked or late
# deployment.json fetch instead of falling back to the public relay.
with open("/usr/share/nginx/html/deployment.json", encoding="utf-8") as policy_file:
    policy_doc = json.load(policy_file)
overpass_url = policy_doc.get("osm", {}).get("overpassUrl")
if overpass_url:
    deployment["VITE_GEOLIBRE_OVERPASS_URL"] = overpass_url
    print("Overpass API endpoint: " + overpass_url)

layer_library_url = policy_doc.get("layerLibrary", {}).get("url")
if layer_library_url:
    deployment["VITE_GEOLIBRE_LAYER_LIBRARY_URL"] = layer_library_url

# Capabilities also ride in the runtime config, which loads synchronously, so an
# env-set grant survives a blocked or late deployment.json. "none" grants nothing.
capabilities_env = os.environ.get("GEOLIBRE_CAPABILITIES", "").strip()
if capabilities_env:
    capabilities = parse_capabilities_env(capabilities_env)
    deployment["VITE_GEOLIBRE_CAPABILITIES"] = ",".join(capabilities) or "none"

with open("/usr/share/nginx/html/geolibre-runtime-config.js", "w") as output:
    output.write("window.__GEOLIBRE_DEPLOYMENT_ENV__ = ")
    json.dump(deployment, output, separators=(",", ":"))
    output.write(";\n")
    for global_name, global_value in browser_globals.items():
        output.write("window." + global_name + " = ")
        json.dump(global_value, output)
        output.write(";\n")
'

# Strip surrounding whitespace exactly as the Python block above does, so the boot
# log reports the value that actually landed in the runtime config rather than the
# raw variable (`" off "` is disabled there, and should read as disabled here too).
trim() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

if [ -n "$(trim "${GEOLIBRE_SHARE_URL:-}")" ]; then
  SHARE_URL_LOG=$(trim "$GEOLIBRE_SHARE_URL")
  # Case-insensitive to match the Python validator above and the client's
  # resolveShareHost, both of which lowercase before comparing to "off".
  case "$SHARE_URL_LOG" in
    [oO][fF][fF]) echo "Project sharing disabled (GEOLIBRE_SHARE_URL=off)." ;;
    *) echo "Project sharing server: $SHARE_URL_LOG" ;;
  esac
fi

if [ -n "$(trim "${GEOLIBRE_PROJECT_STORAGE:-}")" ]; then
  PROJECT_STORAGE_LOG=$(trim "$GEOLIBRE_PROJECT_STORAGE" | tr '[:upper:]' '[:lower:]')
  echo "Default project storage: $PROJECT_STORAGE_LOG"
fi

if [ -n "$(trim "${GEOLIBRE_COLLAB_URL:-}")" ]; then
  echo "Collaboration relay: $(trim "$GEOLIBRE_COLLAB_URL")"
fi

if [ -n "$(trim "${GEOLIBRE_GEOLENS_URL:-}")" ]; then
  GEOLENS_URL_LOG=$(trim "$GEOLIBRE_GEOLENS_URL")
  case "$GEOLENS_URL_LOG" in
    [oO][fF][fF]) echo "GeoLens disabled (GEOLIBRE_GEOLENS_URL=off)." ;;
    *) echo "GeoLens server: $GEOLENS_URL_LOG" ;;
  esac
fi

if [ -n "$(trim "${GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT:-}")" ]; then
  echo "NASA OPERA news proxy: $(trim "$GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT")"
elif [ -n "${GEOLIBRE_AI_URL:-}" ]; then
  # "routed through", not "enabled": whether search actually works depends on the
  # Worker holding TAVILY_API_KEY, which this container has no way to see. Without
  # it the route answers 503 to every request.
  echo "NASA OPERA news search routed through $GEOLIBRE_AI_URL (requires TAVILY_API_KEY on the Worker)."
fi

if [ -n "${GEOLIBRE_EMBED_ORIGINS:-}" ]; then
  echo "Embed postMessage API enabled for: $GEOLIBRE_EMBED_ORIGINS"
fi

if [ "$(printf '%s' "$(trim "${GEOLIBRE_BUILTIN_SERVICES:-}")" | tr '[:upper:]' '[:lower:]')" = "off" ]; then
  echo "Built-in starter services: hidden (GEOLIBRE_BUILTIN_SERVICES=off)"
fi

case "$(trim "${GEOLIBRE_DISABLE_REGIONAL_BASEMAPS:-}" | tr '[:upper:]' '[:lower:]')" in
  1 | true) echo "Regional basemaps (served from mainland China): disabled" ;;
  0 | false) echo "Regional basemaps (served from mainland China): enabled" ;;
esac

case "$(trim "${GEOLIBRE_CSP_ALLOW_LOOPBACK:-}" | tr '[:upper:]' '[:lower:]')" in
  0 | false) echo "Content-Security-Policy: http: and ws: connections to loopback blocked, https: still allowed (GEOLIBRE_CSP_ALLOW_LOOPBACK=0)." ;;
esac

if [ -n "$(trim "${GEOLIBRE_CLERK_PUBLISHABLE_KEY:-}")" ]; then
  # Lower-cased to match the Python validator above, which compares after
  # `.lower()` — so a spelling like `TRue` enables the screen and must not then
  # be logged as a plain sign-in gate.
  case "$(trim "${GEOLIBRE_CLERK_WAITLIST:-}" | tr '[:upper:]' '[:lower:]')" in
    1 | true) echo "Clerk sign-in gate enabled, with the waitlist screen." ;;
    *) echo "Clerk sign-in gate enabled." ;;
  esac
fi

if [ -n "$(trim "${GEOLIBRE_AUTH0_DOMAIN:-}")" ]; then
  # Normalized the same way the Python blocks above do, so an operator diffing
  # this line against the generated runtime config and CSP sees the one host all
  # three actually use — pasting "https://tenant.us.auth0.com/" is expected, and
  # echoing it back verbatim would not match either generated file. Two
  # scheme-specific expressions rather than one case-insensitive match, which is
  # a GNU sed extension.
  echo "Auth0 sign-in gate enabled for $(trim "$GEOLIBRE_AUTH0_DOMAIN" |
    tr '[:upper:]' '[:lower:]' |
    sed -e 's#^http://##' -e 's#^https://##' |
    cut -d/ -f1)."
fi

# Render the nginx config from the immutable image template on every boot. The
# template is never mutated, so a container *restart* (which re-runs this script
# with a freshly generated token but keeps the writable layer) always writes a
# config whose forwarded token matches the token exported to uvicorn above.
# Python's str.replace handles the token literally (no shell/sed metacharacter
# surprises).
python -c '
import json
import os
import re
import base64
from urllib.parse import urlsplit

token = os.environ["GEOLIBRE_SIDECAR_TOKEN"]

# A self-hosted relay has to be allowed in connect-src or the browser blocks its
# WebSocket: the directive has a bare "https:" (so any share host works) but no
# bare "wss:". Only the origin is inserted -- CSP source expressions do not take a
# path. The value comes from the deployment.json written (and validated) above, so
# a relay set only in a mounted GEOLIBRE_DEPLOYMENT_FILE is covered too.
with open("/usr/share/nginx/html/deployment.json", encoding="utf-8") as policy_file:
    collab = json.load(policy_file).get("sharing", {}).get("collabUrl", "")
# Carries its own leading space so the header is byte-identical to the template
# when no relay is configured.
collab_src = ""
if collab:
    parsed = urlsplit(collab)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    # Re-checked here rather than trusting the validator: this string goes into a
    # quoted nginx directive, so it must be a plain origin or nothing at all.
    if not re.fullmatch(r"[A-Za-z]+://[A-Za-z0-9.\-:\[\]]+", origin):
        raise SystemExit(f"ERROR: deployment.json sharing.collabUrl is not a plain origin: {collab!r}.")
    collab_src = f" {origin}"

# Clerk loads its browser SDK from the Frontend API hostname encoded in the
# publishable key. Add only that exact hostname to script-src. The remaining
# documented Clerk requirements are fixed origins in the nginx template.
#
# The runtime-config block above already decoded and validated this same key
# (`set -e` means we never get here if it rejected one), but the decode is
# repeated with its own try/except rather than relying on that ordering: this is
# a separate `python -c` process, so an edit that reorders, extracts, or drops
# the earlier block would otherwise turn an invalid key into a raw traceback
# instead of the clean ERROR message.
clerk_src = ""
clerk_frame_src = ""
clerk_key = os.environ.get("GEOLIBRE_CLERK_PUBLISHABLE_KEY", "").strip()
if clerk_key:
    if not clerk_key.startswith(("pk_test_", "pk_live_")):
        raise SystemExit(
            "ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY must be a Clerk publishable key (pk_test_... or pk_live_...)."
        )
    try:
        encoded = clerk_key.split("_", 2)[2]
        encoded += "=" * (-len(encoded) % 4)
        clerk_fapi = base64.b64decode(encoded, altchars="-_", validate=True).decode()
    except (IndexError, ValueError, UnicodeDecodeError) as error:
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY is invalid.") from error
    if not clerk_fapi.endswith("$"):
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY is invalid.")
    clerk_fapi = clerk_fapi[:-1]
    if not re.fullmatch(r"[A-Za-z0-9.-]+", clerk_fapi) or "." not in clerk_fapi:
        raise SystemExit("ERROR: GEOLIBRE_CLERK_PUBLISHABLE_KEY contains an invalid Frontend API host.")
    clerk_src = f" https://{clerk_fapi} https://challenges.cloudflare.com https://*.protect.clerk.com"
    clerk_frame_src = " https://challenges.cloudflare.com https://*.protect.clerk.com"

# Auth0 needs no script-src entry -- its SDK is bundled into the app -- and its
# token endpoint is already covered by the bare `https:` in connect-src. What it
# does need is frame-src for the hidden silent-authentication iframe the SDK
# opens against the tenant to restore a session. Validated independently of the
# runtime-config block above for the same reason the Clerk decode is: this is a
# separate `python -c` process, so an edit that reorders or drops that block must
# not turn a bad value into a raw traceback here.
auth0_frame_src = ""
auth0_domain = os.environ.get("GEOLIBRE_AUTH0_DOMAIN", "").strip()
if auth0_domain:
    auth0_host = re.sub(r"^https?://", "", auth0_domain, flags=re.IGNORECASE).split("/")[0].lower()
    if not re.fullmatch(r"[a-z0-9.-]+", auth0_host) or "." not in auth0_host:
        raise SystemExit(
            "ERROR: GEOLIBRE_AUTH0_DOMAIN must be a tenant hostname such as example.us.auth0.com."
        )
    auth0_frame_src = f" https://{auth0_host}"

# Loopback in connect-src lets local development read data from a dev server on
# another port. On a shared host loopback is the machine of each visitor, so an
# operator can leave it out. An unrecognized value stops the boot: an operator
# who meant to close this must not get it open.
loopback_setting = os.environ.get("GEOLIBRE_CSP_ALLOW_LOOPBACK", "").strip().lower()
if loopback_setting not in ("", "0", "1", "false", "true"):
    raise SystemExit("ERROR: GEOLIBRE_CSP_ALLOW_LOOPBACK must be 1, true, 0, or false.")
loopback_src = ""
if loopback_setting not in ("0", "false"):
    loopback_src = " http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*"

def _trusted_header_value(env_name, example, allow_underscores=True):
    header = os.environ.get(env_name, "").strip()
    if not header:
        return "\"\""
    pattern = r"[A-Za-z][A-Za-z0-9_-]{0,63}" if allow_underscores else r"[A-Za-z][A-Za-z0-9-]{0,63}"
    if not re.fullmatch(pattern, header):
        if not allow_underscores:
            raise SystemExit(
                f"ERROR: {env_name} must be a hyphenated HTTP header name without underscores "
                f"(nginx ignores underscored headers by default; for example {example})."
            )
        raise SystemExit(
            f"ERROR: {env_name} must be a valid HTTP header name "
            f"(for example {example})."
        )
    return "$http_" + header.lower().replace("-", "_")

if os.environ.get("GEOLIBRE_TRUSTED_ROLES_HEADER", "").strip() and not os.environ.get("GEOLIBRE_TRUSTED_USER_HEADER", "").strip():
    raise SystemExit(
        "ERROR: GEOLIBRE_TRUSTED_ROLES_HEADER requires GEOLIBRE_TRUSTED_USER_HEADER."
    )

tenant_header_value = _trusted_header_value("GEOLIBRE_TRUSTED_TENANT_HEADER", "X-Auth-Request-User")
user_header_value = _trusted_header_value("GEOLIBRE_TRUSTED_USER_HEADER", "X-Auth-Request-User", allow_underscores=False)
roles_header_value = _trusted_header_value("GEOLIBRE_TRUSTED_ROLES_HEADER", "X-Auth-Request-Groups", allow_underscores=False)

src = open("/etc/nginx/nginx.conf.template").read()
rendered = (
    src.replace("__GEOLIBRE_SIDECAR_TOKEN__", token).replace(
        "__GEOLIBRE_TENANT_HEADER_VALUE__", tenant_header_value
    ).replace(
        "__GEOLIBRE_USER_HEADER_VALUE__", user_header_value
    ).replace(
        "__GEOLIBRE_ROLES_HEADER_VALUE__", roles_header_value
    ).replace(
        "__GEOLIBRE_LOOPBACK_CONNECT_SRC__", loopback_src
    ).replace(
        "__GEOLIBRE_COLLAB_CONNECT_SRC__", collab_src
    ).replace(
        "__GEOLIBRE_CLERK_SCRIPT_SRC__", clerk_src
    ).replace(
        "__GEOLIBRE_CLERK_FRAME_SRC__", clerk_frame_src
    ).replace(
        "__GEOLIBRE_AUTH0_FRAME_SRC__", auth0_frame_src
    )
)
# Create the rendered config directly with mode 0640 so the embedded per-boot
# sidecar token is never world-readable even briefly.
conf_path = "/etc/nginx/conf.d/default.conf"
conf_fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
with os.fdopen(conf_fd, "w", encoding="utf-8") as conf_file:
    os.fchmod(conf_file.fileno(), 0o640)
    conf_file.write(rendered)
'
if [ "$(id -u)" = "0" ]; then
  chown root:www-data /etc/nginx/conf.d/default.conf
fi
chmod 640 /etc/nginx/conf.d/default.conf

AUTH_CONF=/etc/nginx/geolibre-auth.conf
HTPASSWD=/etc/nginx/.htpasswd

# Optional HTTP Basic Auth: when both GEOLIBRE_AUTH_USER and
# GEOLIBRE_AUTH_PASSWORD are set, protect the whole server (app + /sidecar
# proxy) behind a single credential. The snippet and htpasswd are rewritten on
# every start so toggling the env vars across restarts behaves as expected.
# /healthz is exempted in nginx.conf so the container HEALTHCHECK keeps
# passing. Basic Auth is cleartext without TLS; front the container with an
# HTTPS proxy on untrusted networks.
if [ -n "${GEOLIBRE_AUTH_USER:-}" ] || [ -n "${GEOLIBRE_AUTH_PASSWORD:-}" ]; then
  if [ -z "${GEOLIBRE_AUTH_USER:-}" ] || [ -z "${GEOLIBRE_AUTH_PASSWORD:-}" ]; then
    echo "ERROR: GEOLIBRE_AUTH_USER and GEOLIBRE_AUTH_PASSWORD must be set together." >&2
    exit 1
  fi
  case "$GEOLIBRE_AUTH_USER" in
    *:*)
      echo "ERROR: GEOLIBRE_AUTH_USER must not contain ':' (htpasswd field separator)." >&2
      exit 1
      ;;
    '#'*)
      echo "ERROR: GEOLIBRE_AUTH_USER must not start with '#' (htpasswd treats such lines as comments)." >&2
      exit 1
      ;;
  esac
  # An embedded newline would make `openssl passwd -stdin` hash each line
  # separately and corrupt the single-entry htpasswd; a CR (e.g. from a
  # CRLF-terminated --env-file) would silently become part of the stored
  # credential. Fail loudly instead.
  NL='
'
  CR=$(printf '\r')
  case "${GEOLIBRE_AUTH_USER}${GEOLIBRE_AUTH_PASSWORD}" in
    *"$NL"*|*"$CR"*)
      echo "ERROR: GEOLIBRE_AUTH_USER and GEOLIBRE_AUTH_PASSWORD must not contain newlines or carriage returns." >&2
      exit 1
      ;;
  esac
  # -6 = SHA-512 crypt (supported by nginx via glibc crypt(), stronger than
  # the MD5-based apr1); -stdin keeps the password out of openssl's argv.
  HASH=$(printf '%s\n' "$GEOLIBRE_AUTH_PASSWORD" | openssl passwd -6 -stdin)
  printf '%s:%s\n' "$GEOLIBRE_AUTH_USER" "$HASH" > "$HTPASSWD"
  # nginx workers (www-data) open the htpasswd at request time.
  chown root:www-data "$HTPASSWD"
  chmod 640 "$HTPASSWD"
  cat > "$AUTH_CONF" <<'EOF'
auth_basic "GeoLibre";
auth_basic_user_file /etc/nginx/.htpasswd;
EOF
  echo "HTTP Basic Auth enabled for user '$GEOLIBRE_AUTH_USER'."
else
  printf '# Basic Auth disabled (GEOLIBRE_AUTH_USER/GEOLIBRE_AUTH_PASSWORD not set).\n' > "$AUTH_CONF"
  rm -f "$HTPASSWD"
fi

# Scrub nginx-only secrets from the process environment before spawning the
# sidecar or exec'ing nginx so child processes cannot read them from os.environ.
BROKER_CREDENTIAL_ENVS="$(python /usr/local/lib/geolibre/credential_broker.py --print-credential-envs)"
set -f
for var_name in $BROKER_CREDENTIAL_ENVS; do
  unset "$var_name"
done
set +f
unset BROKER_CREDENTIAL_ENVS var_name \
  GEOLIBRE_AI_PROXY_TOKEN \
  GEOLIBRE_AI_PROXY_URL \
  GEOLIBRE_AUTH_USER \
  GEOLIBRE_AUTH_PASSWORD \
  GEOLIBRE_CREDENTIAL_BROKER \
  GEOLIBRE_CREDENTIAL_BROKER_FILE \
  HASH

if [ "${GEOLIBRE_DISABLE_SIDECAR:-0}" = "1" ]; then
  echo "Sidecar disabled: GEOLIBRE_DISABLE_SIDECAR=1."
elif [ "$SIDECAR_START" = "1" ]; then
  echo "Sidecar starting: deployment capabilities permit sidecar routes."
  if [ -n "${GEOLIBRE_TRUSTED_USER_HEADER:-}" ] && [ -z "${GEOLIBRE_IDENTITY_JWT_SECRET:-}" ]; then
    export GEOLIBRE_TRUST_IDENTITY_HEADERS=1
  fi
  SIDECAR_USER="${GEOLIBRE_SIDECAR_USER:-geolibre}"
  if [ "$(id -u)" = "0" ]; then
    if ! id -u "$SIDECAR_USER" >/dev/null 2>&1; then
      echo "ERROR: Sidecar user '$SIDECAR_USER' does not exist; refusing to run sidecar as root." >&2
      exit 1
    fi
    SIDECAR_UID="$(id -u "$SIDECAR_USER")"
    SIDECAR_GID="$(id -g "$SIDECAR_USER")"
    if [ "$SIDECAR_UID" = "0" ]; then
      echo "ERROR: GEOLIBRE_SIDECAR_USER must be a non-root user." >&2
      exit 1
    fi
    SIDECAR_HOME="$(python -c 'import pwd, sys; print(pwd.getpwnam(sys.argv[1]).pw_dir)' "$SIDECAR_USER")"
    case "$SIDECAR_HOME" in
      /var/lib/geolibre|/var/lib/geolibre/*|/home/*)
        if [ -L "$SIDECAR_HOME" ]; then
          echo "ERROR: Sidecar home '$SIDECAR_HOME' must not be a symlink." >&2
          exit 1
        fi
        SIDECAR_CACHE="${SIDECAR_HOME}/.cache"
        if [ -L "$SIDECAR_CACHE" ]; then
          rm -f "$SIDECAR_CACHE"
        fi
        mkdir -p "$SIDECAR_CACHE"
        chown -h "$SIDECAR_UID:$SIDECAR_GID" "$SIDECAR_HOME" "$SIDECAR_CACHE"
        ;;
      *)
        # Never chown arbitrary system directories (e.g. /bin, /usr, /) if an
        # operator selects an account whose home is outside dedicated user paths.
        SIDECAR_CACHE="/tmp/geolibre-cache-${SIDECAR_UID}"
        if [ -L "$SIDECAR_CACHE" ]; then
          rm -f "$SIDECAR_CACHE"
        fi
        mkdir -p "$SIDECAR_CACHE"
        chmod 700 "$SIDECAR_CACHE"
        chown -h "$SIDECAR_UID:$SIDECAR_GID" "$SIDECAR_CACHE"
        ;;
    esac
    if [ -d /data ] && ! setpriv --reuid="$SIDECAR_UID" --regid="$SIDECAR_GID" --init-groups test -w /data; then
      echo "WARNING: /data is not writable by sidecar user '$SIDECAR_USER' (uid $SIDECAR_UID); conversion outputs to /data require write access for uid/gid $SIDECAR_UID:$SIDECAR_GID." >&2
    fi
    HOME="$SIDECAR_HOME" XDG_CACHE_HOME="$SIDECAR_CACHE" \
      setpriv --reuid="$SIDECAR_UID" --regid="$SIDECAR_GID" --init-groups --no-new-privs \
      python -m uvicorn geolibre_server.app.main:app \
        --host 127.0.0.1 --port 8765 &
  else
    python -m uvicorn geolibre_server.app.main:app \
      --host 127.0.0.1 --port 8765 &
  fi
else
  echo "Sidecar disabled: neither processing:run nor data:add is granted."
fi

exec nginx -g 'daemon off;'
