# Self-Hosting & Private Data

GeoLibre is a client-side application: the map, the layers, and the analysis all
run in the browser or in the desktop shell, and nothing is uploaded to a GeoLibre
service unless you explicitly use an optional online feature (see
[Privacy Policy](privacy.md)). That makes it a good fit for organizations that
cannot put their data on a public host at all: Indigenous and local communities
managing their own monitoring data, health and humanitarian programs, protected
species records, or any deployment where the data must stay on infrastructure the
organization controls.

What GeoLibre does **not** do is host your data. It reads data from wherever you
point it. So a private deployment is really two questions:

1. **Where do the datasets and projects live, and who is allowed to read them?**
2. **How does GeoLibre reach them from the browser?**

This page answers both. The short version:

!!! tip "Recommended setup"
    Host your data with **[GeoLens](https://getgeolens.com)**, a self-hosted
    spatial catalog (FastAPI + PostGIS) with accounts, per-dataset permissions,
    and OGC/STAC APIs. Host the **GeoLibre web build** next to it on the *same
    origin*, behind the *same* authentication layer. Then use GeoLibre's built-in
    **GeoLens plugin** to search the catalog and add datasets to the map. Every
    byte is served from your own origin to an authenticated browser and to
    nowhere else, credentials are sent only to that origin, and there is no CORS
    to configure.

## Why same-origin matters

Everything GeoLibre fetches is fetched by the browser, so the browser's rules
apply:

- **Cookies.** GeoLibre's requests use the browser default credentials mode
  (`same-origin`). A session cookie set by your SSO layer is sent automatically
  when the data URL is on the **same origin** as the app, and is **not** sent
  when it is on a different origin. So a cookie-gated dataset works out of the
  box on one origin, and cross-origin it fails whatever the server does, because
  the request arrives with no cookie for the server to check. Same-origin is
  necessary but not sufficient: the cookie's own `Path` still has to cover the
  URL being requested, so set it to `Path=/` for a layout that spreads the app,
  the API, and the project files across sibling paths.
- **CORS.** Same-origin requests need no CORS headers at all. Cross-origin ones
  need the data host to allow your GeoLibre origin explicitly.
- **Tile requests.** MapLibre issues raster and vector tile requests itself.
  Those follow the same cookie and CORS rules, which is why a tile endpoint
  gated by a session cookie only works when it is same-origin.
- **`?url=` projects.** A `.geolibre.json` loaded through the
  [`?url=` deep link](user-guide/embedding.md#url-parameters) is fetched the same
  way, so a project file behind your SSO layer loads when the app is served from
  that same origin, and fails with a network/CORS error when it is not.
- **Content Security Policy.** The Docker image allows `https:` in
  `connect-src`, plus loopback for local development, so a self-hosted data
  server reached through it must be over **HTTPS** (plain `http://` works only
  on `localhost` / `127.0.0.1`). The desktop app additionally allows plain
  `http:` to any host, so it can reach a self-hosted Ollama, SamGeo, or other
  service on your local network without HTTPS (issue #2620).

Putting GeoLibre and the data on one origin turns all five of these from
configuration problems into non-problems.

## Architecture

```mermaid
flowchart LR
  U[Browser: one HTTPS origin, one session] --> P[Reverse proxy: TLS + SSO]
  P --> L[GeoLibre web build at /gis]
  P --> G[GeoLens catalog and API at /api]
  P --> S[Project files at /projects]
  G --> D[(PostGIS + object storage)]
  L -.reads.-> G
  L -.reads.-> S
```

One hostname, one login, three paths. GeoLibre at `/gis` reads saved projects
at `/projects/...` with the visitor's SSO session. It reads the catalog at `/api`
and the tiles at `/api/tiles/...` anonymously for public datasets, and with the
visitor's GeoLens API key for private ones.

## 1. Host the data with GeoLens

[GeoLens](https://github.com/geolens-io/geolens) is an open-source, self-hosted
geospatial data catalog and map builder built on FastAPI, PostGIS, React, and
MapLibre. It is the piece GeoLibre deliberately does not try to be, and the two
line up well:

| GeoLens provides | GeoLibre consumes it as |
| --- | --- |
| Dataset search (fuzzy plus optional semantic ranking over pgvector) | The catalog list in the GeoLens plugin panel |
| Signed XYZ vector tiles (MVT) | A vector tile layer, token refreshed automatically |
| OGC API Features (`/api/collections/{id}/items`) | A GeoJSON layer with full attributes |
| STAC 1.0 and server-rendered raster tiles | A raster layer |
| Per-dataset permissions, accounts, OAuth 2.0 / OIDC SSO, per-user API keys | The identity that decides what the plugin can see |
| Uploads of Shapefile, GeoPackage, GeoJSON, GeoParquet, CSV, XLSX, GeoTIFF/COG | Nothing to convert by hand |

Your data stays in standard PostGIS and open formats, so nothing about this
choice is one-way.

Install it with Docker Compose on the same VM:

```bash
curl -fsSL https://getgeolens.com/install.sh | sh
```

Then set at least these in its `.env` before exposing it (see the
[GeoLens configuration reference](https://docs.getgeolens.com/guides/quickstart/configuration/)):

| Variable | Why it matters here |
| --- | --- |
| `PUBLIC_APP_URL` / `PUBLIC_API_URL` | The browser-facing URLs. These are what you type into the GeoLibre plugin, so they must be the public HTTPS ones, not the Compose service names. |
| `CORS_ALLOWED_ORIGINS` | Only needed if GeoLibre is served from a **different** origin. List that origin exactly. |
| `ENVIRONMENT=production` | Hides the API docs endpoints and hardens OAuth cookies. |
| `JWT_SECRET_KEY` | Signing secret for sessions. |

Upload your datasets and keep them private: GeoLens uses role-based access
control with per-dataset permissions. The GeoLibre plugin reads private datasets
with a per-user GeoLens API key pasted into the plugin panel. Hosting both on one
origin removes the need for CORS, but it does not sign the plugin in: GeoLens
authorizes API requests with a bearer token or an API key, never with a cookie.

## 2. Host the GeoLibre web build next to it

The published image serves the production web build with nginx:

```bash
docker run -d --name geolibre -p 8081:80 \
  -e GEOLIBRE_SHARE_URL=off \
  ghcr.io/opengeos/geolibre:latest
```

For a deployment under a path such as `/gis`, bake the base path in at build
time and strip the prefix in your proxy:

```bash
docker build --build-arg GEOLIBRE_APP_BASE=/gis/ -t geolibre-private .
```

The recommended deployment contract is the runtime [`deployment.json` policy](deployment-policy.md).
On Docker, `GEOLIBRE_DEPLOYMENT_FILE` selects a read-only source file (for
example `/etc/geolibre/deployment.json`); startup strictly validates it, then
applies nonblank environment overrides field by field and writes generated
policy at `/usr/share/nginx/html/deployment.json`, served at `/deployment.json`.
Never mount the source over that generated output. Without a source or
overrides, startup generates `{"version":1}`. The client resolves policy,
runtime environment, then build environment. Docker nginx enforces only its
generated final policy; build-only grants do not configure its guards.

| Variable | Recommended value | Effect |
| --- | --- | --- |
| `GEOLIBRE_DEPLOYMENT_FILE` | unset, or mounted source policy | Validated at boot; generated public file is `/usr/share/nginx/html/deployment.json`, served at `/deployment.json`. |
| `GEOLIBRE_CAPABILITIES` | unset, or capabilities to grant | Runtime field override; `none` grants none. Unknown names stop boot. Final generated policy controls nginx sidecar guards and sidecar startup. |
| `GEOLIBRE_AI_URL` / `GEOLIBRE_AI_PROXY_URL` / `GEOLIBRE_AI_PROXY_TOKEN` | unset, or approved proxy trio | `GEOLIBRE_AI_URL=/ai` overrides policy to enable AI. The proxy URL must be an HTTPS origin without credentials/path/query/fragment; token only `[A-Za-z0-9._-]`. Missing or invalid configuration stops boot. Keep upstream URL and token private. |
| `VITE_GEOLIBRE_CAPABILITIES` (legacy build arg; still honoured) | unset, or capabilities to grant | Client fallback only; does not configure nginx guards. |
| `GEOLIBRE_AI_MODEL` | optional, with `GEOLIBRE_AI_URL` | Overrides policy model only when `GEOLIBRE_AI_URL` is set. |
| `GEOLIBRE_COLLAB_URL` | unset, or your own relay | Unset leaves [live collaboration](collaboration.md) dark. Set it to a `wss://` relay you run if you want multiplayer editing without the hosted relay. |
| `GEOLIBRE_PROJECT_STORAGE` | unset (`local`), or `server` | When set to `server`, projects save to and open from the configured projects server (`GEOLIBRE_SHARE_URL`) by default instead of local `.geolibre` files: Save uploads a private project to the server, and the Open shortcut (Ctrl/Cmd+O) opens the Gallery on your projects instead of a local file picker. **Open from › File…** in the Project menu still opens a local `.geolibre` file. Requires `GEOLIBRE_SHARE_URL` to be set and not `off`. |
| `GEOLIBRE_GEOLENS_URL` | unset for the image default, `same-origin`, your GeoLens URL, or `off` | Pre-fills and automatically connects the GeoLens plugin. The stock image defaults to the browser origin, which suits a GeoLens API co-located behind the same reverse proxy. A URL must be a server root without a query or fragment. `off` keeps the panel idle until the user chooses a server. The last successful server is remembered per browser. |
| `GEOLIBRE_OVERPASS_URL` | unset for the public relay, or your own Overpass API interpreter URL | Points the OSM downloader (and the OSM-backed God's Eye View feeds) at an Overpass instance you run or trust, such as `https://overpass.example.com/api/interpreter`, instead of the public relay `https://tiles.geolibre.app/overpass`. Must be `https://` on a DNS name or IPv4 address without credentials, a query, or a fragment; anything else fails the boot. Browsers call it directly, so it must be reachable from every viewer and allow the GeoLibre origin via CORS (or be proxied under the GeoLibre origin). Plain `http://` is rejected, even on loopback, because the web CSP allows `https:` only. A configured endpoint never falls back to `api.openstreetmap.org`. |
| `GEOLIBRE_AUTH_USER` / `GEOLIBRE_AUTH_PASSWORD` | set, for a quick single credential | nginx Basic Auth over the app and the `/sidecar` API. One shared credential, not accounts. Use a real auth proxy for multi-user or SSO. |
| `GEOLIBRE_CLERK_PUBLISHABLE_KEY` | unset, or a Clerk publishable key | Unset keeps the app public and does not load Clerk. A key requires individual users to sign in before the web interface renders; protect server APIs separately. |
| `GEOLIBRE_CLERK_WAITLIST` | unset, or `1` alongside a Clerk key | Adds Clerk's waitlist form to the sign-in screen, so visitors can request access and you approve each one from the Clerk Dashboard. Leave unset for an invite-only ("restricted") instance, where nothing would act on a request. |
| `GEOLIBRE_AUTH0_DOMAIN` / `GEOLIBRE_AUTH0_CLIENT_ID` | unset, or both, if you use Auth0 instead of Clerk | The same sign-in gate backed by Auth0 Universal Login. Both are required together, and the container refuses to start if Clerk is configured as well — pick one provider. |
| `GEOLIBRE_CONVERSION_ROOTS` | `/data` (the image default) | Confines every sidecar read and write to the mounted directory. The sidecar runs as the unprivileged `geolibre` user (uid/gid `1000`), so host directories bind-mounted at `/data` for conversion outputs must be writable by uid/gid `1000` (for example `chown -R 1000:1000` on an existing root-owned directory). |
| `GEOLIBRE_SIDECAR_USER` | unset (`geolibre`, uid/gid `1000`) | Unprivileged container account used to run the bundled Python sidecar when the container starts as root. Must exist in the image and have a non-zero UID; unset defaults to `geolibre`. |
| `GEOLIBRE_SIDECAR_TOKEN` | unset (random per boot) | Shared secret sent by nginx as `X-GeoLibre-Token` and verified by uvicorn on every `/sidecar/` request (never exposed to the browser). Unset auto-generates a fresh 32-character hex token (`secrets.token_hex(16)`) on every boot. An operator override must be non-empty and contain only `[A-Za-z0-9._-]`, or container startup fails. |
| `GEOLIBRE_POSTGIS_HOSTS` | unset unless needed | The sidecar's PostGIS endpoints refuse every destination until this names the allowed databases, so a caller cannot aim them at hosts only the container can reach. |
| `GEOLIBRE_SAVED_VIEWS_FILE` / `GEOLIBRE_SAVED_VIEWS` | unset unless needed | Path to a server-side JSON file (or inline JSON) defining named PostGIS and SQL Server saved views with parameterized attribute predicates, WGS84 spatial filters, field allowlists, capability limits, caller authorization (`allowed_roles` / `allowed_users`), and own-features-only rules (set one, never both). |
| `GEOLIBRE_POSTGIS_REQUIRE_VIEW` / `GEOLIBRE_MSSQL_REQUIRE_VIEW` | unset (`0`), or `1` | When `1`, blocks direct unfiltered `/postgis/read` + `/postgis/write` (or `/mssql/read` + `/mssql/write`) requests with HTTP 403 unless a server-configured saved view is referenced. Per-table enforcement can also be set via `require_view_for_tables` inside the saved views JSON. |
| `GEOLIBRE_IDENTITY_JWT_SECRET` | unset unless needed | Enables HS256 JWT verification on `X-GeoLibre-Identity-Token` for caller identity and roles on saved views (optional `GEOLIBRE_IDENTITY_JWT_ISSUER` and `GEOLIBRE_IDENTITY_JWT_AUDIENCE`). When set, unsigned `X-GeoLibre-User` / `X-GeoLibre-Roles` headers are ignored. |
| `GEOLIBRE_TRUSTED_USER_HEADER` / `GEOLIBRE_TRUSTED_ROLES_HEADER` | unset (headers stripped) | In Docker behind an authenticating gateway (when JWT mode is not used), names hyphenated proxy headers (no underscores; nginx ignores underscored headers by default) to forward as `X-GeoLibre-User` and `X-GeoLibre-Roles`, and enables `GEOLIBRE_TRUST_IDENTITY_HEADERS=1` on the sidecar. Unset by default so nginx strips untrusted client-supplied values and the sidecar ignores unsigned identity headers (fail closed). **Security requirements:** clients must not be able to reach nginx directly without passing through the authenticating gateway, header mode is only safe when the sidecar is reachable solely through that stripping proxy, and when `GEOLIBRE_TRUSTED_ROLES_HEADER` is set the gateway must unconditionally overwrite that header on every request (sending an empty value when the user has no roles) so clients cannot smuggle roles. |
| `GEOLIBRE_TRUSTED_TENANT_HEADER` | unset (header stripped) | In Docker behind an authenticating reverse proxy or gateway, names the request header (matching `[A-Za-z][A-Za-z0-9_-]{0,63}`, for example `X-Auth-Request-User`; prefer hyphenated names because nginx ignores underscored headers by default) whose value nginx forwards to the sidecar as `X-GeoLibre-Tenant`. Unset by default so nginx strips untrusted client-supplied `X-GeoLibre-Tenant` values (and unconditionally clears `X-GeoLibre-Session`). Invalid header names fail container startup. Forwarded tenant values must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (1 to 64 ASCII letters, digits, hyphens, or underscores, starting with a letter or digit); other values such as email addresses are rejected with HTTP 400, so map gateway identities to valid tenant IDs before forwarding. **Security requirements:** clients must not be able to reach nginx directly without passing through the authenticating proxy, which must strip or overwrite client-supplied values and set an authenticated, non-empty tenant value on every request. In multi-user deployments, also set `GEOLIBRE_MULTI_TENANT=1` so the sidecar rejects requests missing `X-GeoLibre-Tenant` with HTTP 400 instead of falling back to the shared default scope. |
| `GEOLIBRE_ROW_HASH_SECRET` | unset (uses ephemeral process key) | HMAC key used to sign optimistic-concurrency row tokens on saved views that define a `fields` allowlist, preventing offline guessing of hidden low-entropy columns. **Required** (set to the same stable value on every process) for multi-worker or multi-replica deployments and whenever optimistic-concurrency or offline-outbox saves must survive sidecar restarts. |
| `GEOLIBRE_MSSQL_HOSTS` | unset unless needed | Enables SQL Server endpoints only for the listed hosts/IPs and optional ports. Requires a derived image with the `mssql` extra and separately installed ODBC Driver 18; named instances require a host-only entry. |
| `GEOLIBRE_DB_MAX_FEATURES` | unset (1,000,000) | The most features an editable PostGIS or SQL Server layer may load and save back. Each such layer travels whole as one GeoJSON response and is diffed whole on save, so raise it only as far as the sidecar's and the browser's memory allow (reading a 1.2M-point table produces about 190 MB of GeoJSON and peaks near 2 GB of sidecar memory). On a shared deployment, where several people can read at once, consider lowering it. |
| `GEOLIBRE_MSSQL_ALLOW_MANAGED_IDENTITY` | unset unless needed | Managed identity authentication is disabled, because it signs in as the container's own Azure identity for every caller sharing the sidecar. Set to `1` only when the sidecar is single-tenant and its identity should back database access. `GEOLIBRE_MSSQL_DESKTOP_AUTH=1`, which also enables Windows and interactive Entra sign-in, implies this opt-in, so never set it on a shared sidecar. |
| `GEOLIBRE_LAYER_LIBRARY_URL` | unset, or a URL | Layer Library bundle offered read-only as **Shared layers** in the Browser panel: an `https://` URL (or `http://` on a loopback host), or one relative to the app such as `/layers/library.json`. Sets `layerLibrary.url` in the generated policy, overriding the policy file. See [Deployment Policy: Read-only deployment Layer Library](deployment-policy.md#read-only-deployment-layer-library-layerlibrary). |
| `GEOLIBRE_SERVICES_FILE` | unset, or the path of a mounted services JSON file | Adds your organization's services to the read-only service library in the Browser panel and the Add Data dialog. Sets `services.catalog` in the generated policy, overriding the policy file. A file that cannot be read or validated fails the boot. See [Deployment service library](getting-started.md#deployment-service-library). |
| `GEOLIBRE_BUILTIN_SERVICES` | unset, or `off` | `off` hides the built-in starter services and sets `services.builtins: false` in the generated policy, so only the configured and personal services are offered. Any other nonempty value fails the boot. |
| `GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT` | unset, or your news proxy URL | News search proxy for the NASA OPERA disaster workflow: an `https://` URL (or `http://` on a loopback host). Unset uses `/ai` when `GEOLIBRE_AI_URL` is set, and otherwise leaves news search unconfigured. |
| `GEOLIBRE_DISABLE_REGIONAL_BASEMAPS` | unset, or `1`/`true` to disable them | Disables the regional basemaps (Amap and Tencent), whose tiles are served from mainland China: the basemap dialogs hide them and a project that names one opens on the default basemap with a notice instead of a prompt. `1` or `true` (any case) sets `basemaps.regional: false` in the generated policy; `0` or `false` sets `true`, overriding the policy file. Any other nonblank value fails the boot. `VITE_GEOLIBRE_DISABLE_REGIONAL_BASEMAPS` is the equivalent build arg. See [Deployment Policy: Regional basemaps](deployment-policy.md#regional-basemaps). |
| `GEOLIBRE_DISABLE_SIDECAR` | `1` if you do not need it | Skips uvicorn regardless of capabilities; every `/sidecar/` request returns HTTP 403 with an `application/json` detail response. |
| `GEOLIBRE_EMBED_ORIGINS` | unset, or the exact host page origin | Off by default, so a framed deployment cannot be driven by whoever frames it. |
| `GEOLIBRE_NO_EXTERNAL_CDN` (build arg) | `1` for restricted deployments | Strips GeoLibre's own references to external CDNs (`unpkg.com`, `cdn.jsdelivr.net`) from the build output. Features whose assets are only available from a CDN are disabled or degraded: storymap HTML export, built-in object detection models, ONNX WASM, 3D Tiles Draco/KTX2 decoders, gdal3.js export, and the Mapbox renderer. Pyodide is not hard-disabled — the flag drops only its default index URL, so setting `VITE_PYODIDE_INDEX_URL` to an approved mirror keeps it working. Also forces `GEOLIBRE_PGLITE_CDN=0`, `GEOLIBRE_CEREUS_CDN=0`, `GEOLIBRE_GDAL_CDN=0`, and `GEOLIBRE_DUCKDB_WASM_CDN=0` — so PGlite/PostGIS, CereusDB, and DuckDB-WASM stay **available**, vendored into the build under `/assets/` (at a larger build size) rather than fetched. Note that some third-party packages (DuckDB-WASM, loaders.gl, maplibre-gl-3d-tiles) carry their own internal CDN URLs that this flag cannot remove; see [architecture.md](architecture.md) for the details. Intended for deployments that cannot reference untrusted external CDNs (e.g. enterprise environments with strict CSP requirements). |
| `GEOLIBRE_APP_NAME` | optional, e.g. `Acme Maps` | Replaces "GeoLibre" at the start of the toolbar and in the browser tab title. Whitespace runs collapse to one space and the name is capped at 60 characters. `VITE_GEOLIBRE_APP_NAME` is the equivalent build arg. |
| `VITE_WELCOME_DISABLED=1` (build arg) | optional | Skips the first-launch wizard for every visitor. |

See [Getting Started](getting-started.md#run-with-docker) for the full list.

!!! warning "Before exposing the image publicly"
    `docker/nginx.conf` allows `http://localhost:*` and `http://127.0.0.1:*` in
    `connect-src` so local development can load data from a dev server on
    another port. On a public host that lets the served JavaScript probe each
    visitor's loopback interface. Drop those allowances from the CSP for a
    public deployment.

### Container policy enforcement

The container uses the final deployment policy, after environment overrides,
to guard these route families at nginx. Each row is an **any-of** check: at
least one listed capability must be granted.

| Sidecar route prefix | Required capability (any of) |
| --- | --- |
| `/sidecar/whitebox` | `processing:run` |
| `/sidecar/raster` | `processing:run` |
| `/sidecar/vector` | `processing:run` |
| `/sidecar/pointcloud` | `processing:run` |
| `/sidecar/obia` | `processing:run` |
| `/sidecar/ml` | `processing:run` |
| `/sidecar/sql` | `processing:run` |
| `/sidecar/postgis` | `data:add` |
| `/sidecar/mssql` | `data:add` |
| `/sidecar/conversion` | `processing:run` **or** `data:add` |

A denied route returns HTTP 403 with an `application/json` body containing
`detail`, rather than reaching the sidecar. Omitting `capabilities` grants all
capabilities. If the final grant contains neither `processing:run` nor
`data:add`, uvicorn is not started and all `/sidecar/` requests return that JSON
403 response. `GEOLIBRE_DISABLE_SIDECAR=1` does the same regardless of the grant.

When uvicorn runs, `/health`, `/token-check`, `/docs`, `/redoc`, and
`/openapi.json` remain unguarded by capability grants. `/sidecar/shutdown` is
unconditionally blocked with HTTP 403 in nginx (`docker/nginx.conf`), and the
image sets `GEOLIBRE_DISABLE_SHUTDOWN=1` (`Dockerfile`). This is a route-family
policy, not per-method authorization. Guards use nginx's normalized URI,
including duplicate-slash merging and percent-decoded prefixes.

The final policy also controls `/ai`: `ai.enabled: false`, or an absent
`ai.enabled`, disables the proxy. Enabling it requires all three values:
`GEOLIBRE_AI_URL=/ai`, `GEOLIBRE_AI_PROXY_URL=https://<approved-origin>`, and
`GEOLIBRE_AI_PROXY_TOKEN=<instance-token>`. The URL must be an HTTPS origin
without credentials, path, query or fragment; the token may contain only
`[A-Za-z0-9._-]`. Missing or invalid configuration stops boot.
`GEOLIBRE_AI_URL=/ai` overrides a mounted false value; upstream URL/token alone
do not enable AI. `GEOLIBRE_AI_MODEL` overrides policy only when
`GEOLIBRE_AI_URL` is set. Keep proxy credentials, sidecar token, trusted
proxies, Basic Auth and CSP private; only public policy belongs in the generated
file.

Container route enforcement is configured once at container boot from the
mounted `deployment.json` and `GEOLIBRE_*` environment variables.
[Group-specific deployment policies](deployment-policy.md#group-specific-deployment-policies)
served by a projects server customize the client experience after sign-in, but
never loosen or alter the container's startup-configured nginx route guards.

!!! warning "Container guards are not general authorization"
    These restrictions apply only to the bundled container's nginx routes.
    They do not enforce capabilities on browser WASM engines, desktop
    processing, or separately exposed services. Keep the sidecar and AI
    upstream private behind nginx, retain filesystem confinement, and use
    Basic Auth or a real auth proxy for user authentication. Client-side
    hiding alone is not an authorization boundary.

### Putting both behind one auth layer

Basic Auth is fine for a single shared credential. For accounts or SSO, put
[`oauth2-proxy`](https://oauth2-proxy.github.io/oauth2-proxy/), [Authelia](https://www.authelia.com/),
or Cloudflare Access in front of the *unmodified* image, and route both
applications under one hostname. A minimal Caddy example:

```caddyfile
maps.example.org {
    # Everything is behind the same forward-auth / SSO layer.
    forward_auth authelia:9091 {
        uri /api/verify?rd=https://auth.example.org
        copy_headers Remote-User Remote-Groups Remote-Email
    }

    handle_path /gis/* {
        reverse_proxy geolibre:80
    }

    handle_path /projects/* {
        root * /srv/projects
        file_server
    }

    # Catch-all: GeoLens's own entry point, which serves its UI and routes
    # /api to its API service internally, so one upstream covers both. Check
    # your GeoLens deployment: if it exposes the API on a separate address,
    # give it its own route above this block, and match on `handle` rather than
    # `handle_path` so the `/api` prefix survives (the API expects it).
    handle {
        reverse_proxy geolens:8080
    }
}
```

With that in place:

```text
https://maps.example.org/gis/?url=https://maps.example.org/projects/watershed.geolibre.json
```

opens a private project for an authenticated user and returns the login redirect
for anyone else. No CORS headers, no tokens in URLs, and nothing served to
anyone the SSO layer has not admitted.

!!! important "Two layers of authentication, not one"
    The forward-auth layer decides who reaches the origin. It does not, by
    itself, tell GeoLens who the visitor is: GeoLens applies its own accounts and
    per-dataset permissions, and it authorizes API requests with a bearer token
    or an API key, never with a cookie. The GeoLibre plugin identifies the
    visitor to GeoLens only through the `X-Api-Key` header, so signing in to
    GeoLens in the same browser does not sign the plugin in. Each user who needs
    private datasets creates a per-user API key in GeoLens and pastes it into
    the plugin panel. GeoLens supports OAuth 2.0 / OIDC, so you can point it at
    the same identity provider and users sign in there with the account they
    already have. Without a key, the app loads and public datasets appear while
    private ones stay invisible, which is a confusing failure worth ruling out
    first. `/projects` and other static files behind the proxy are unaffected:
    they are gated by the forward-auth layer alone.

!!! note "`url=` must be absolute"
    The project deep link is validated as an absolute `http(s)` URL, so
    `?url=/projects/watershed.geolibre.json` is ignored. Write the full URL, as
    above. It is still same-origin, so the session cookie is still sent.

#### Passing the signed-in user to the projects server

If you also run the [projects server](server-api.md) (`geolibre-server` in
`docker-compose.yml`), the same proxy can sign users in to it, so Share and the
Project Gallery need no separate GeoLibre password. The server trusts the
proxy's `Remote-User` and `Remote-Email` headers on its sign-in (consent) page
once `GEOLIBRE_PROXY_AUTH=true`, and only on connections from an address listed
in `GEOLIBRE_TRUSTED_PROXIES`:

1. Set `GEOLIBRE_PROXY_AUTH=true` and set `GEOLIBRE_TRUSTED_PROXIES` to the
   address the projects server sees the proxy connect from: a comma-separated
   list of IPs or CIDRs, such as the proxy container's IP or a Docker network
   that contains only the proxy and the server. Every other peer's identity
   headers are ignored. `GEOLIBRE_TRUSTED_PROXIES` alone only trusts the
   proxy's `X-Forwarded-For`.
2. Bind the projects server so only the proxy can reach it. The Compose file
   publishes it on `127.0.0.1` only; drop that port entirely when the proxy runs
   in the same Compose network.
3. The proxy **must strip identity headers sent by the client**. Otherwise
   anyone who reaches a route where the proxy does not overwrite them can claim
   to be any user.

The projects server answers on `/api/*` like GeoLens does, so give it its own
hostname and point the web image's `GEOLIBRE_SHARE_URL` (and the server's
`GEOLIBRE_PUBLIC_URL`) at it. Only the consent page goes through forward auth:
the app calls the token endpoint and the API cross-origin with bearer tokens,
and a login redirect there would break them.

```caddyfile
projects.example.org {
    # Drop client-sent identity headers before anything else runs. Caddy orders
    # request_header ahead of handle, so this precedes the forward_auth below.
    request_header -Remote-User
    request_header -Remote-Email

    # The consent page: forward auth sets the headers for the signed-in user.
    handle /oauth/authorize {
        forward_auth authelia:9091 {
            uri /api/verify?rd=https://auth.example.org
            copy_headers Remote-User Remote-Email
        }
        reverse_proxy geolibre-server:8000
    }

    # `handle`, not `handle_path`: the server expects the /oauth and /api prefixes.
    handle /oauth/* {
        reverse_proxy geolibre-server:8000
    }

    handle /api/* {
        reverse_proxy geolibre-server:8000
    }
}
```

Signing in from the app then opens a consent page that names the proxy user
(`Signed in through your organization's proxy as …`) and asks only for the
device label. The first sign-in creates the account. If your proxy uses other
header names (oauth2-proxy sends `X-Forwarded-User` and `X-Forwarded-Email`),
set `GEOLIBRE_PROXY_USER_HEADER` and `GEOLIBRE_PROXY_EMAIL_HEADER` and strip
those names instead. See
[Trusted-header proxy sign-in](server-api.md#trusted-header-proxy-sign-in) for
the full contract.

The nginx Basic Auth built into the web image (`GEOLIBRE_AUTH_USER` /
`GEOLIBRE_AUTH_PASSWORD`) is not a substitute: it is a single shared
credential, so it cannot tell the projects server who the visitor is.

## 3. Connect GeoLibre to GeoLens

The **GeoLens** plugin is built in. There is nothing to install, no marketplace
step, and no bundled drop-in to deploy: open the **Plugins** menu and choose
**GeoLens**.

In the panel:

1. Pick a server from the list or type your own base URL, for example
   `https://maps.example.org`. Give the server root, not the `/api` path: the
   plugin appends `/api/...` itself. A trailing slash is trimmed for you, and a
   bare hostname is read as `https://`.
2. Leave **API key** empty for public datasets, or paste a GeoLens API key to
   see and read private ones. The key is the only way the plugin reads private
   datasets, on a same-origin deployment too: GeoLens does not authorize API
   requests by cookie.
3. Search the catalog and add a dataset. Vector datasets can be added as **vector
   tiles** (fast, scale to large tables) or as **GeoJSON** through OGC API
   Features (full attributes, editable, subject to a feature limit you can set in
   the panel). Raster datasets are added as server-rendered raster tiles.
4. Each result carries a **Metadata** link back to its page in GeoLens.

Once a dataset is on the map it is an ordinary GeoLibre layer: style it, classify
it, open the [attribute table](user-guide/attribute-table.md), run
[processing tools](user-guide/processing.md) and
[spatial SQL](user-guide/sql-workspace.md) against it, and publish it into a
[Story Map](user-guide/storymaps.md) or an
[embedded map](user-guide/embedding.md).

### Editing back to GeoLens

A dataset added as GeoJSON can be redrawn with the GeoEditor or retyped in the
attribute table, and the plugin's **Edits** section writes the changes back to
the GeoLens dataset feature by feature. This requires credentials **and** a
server with dataset editing enabled (`enable_dataset_editing`, read at connect
time from `/api/settings/feature-flags/`). When it is off, the plugin shows
saving as unavailable rather than offering a write that would fail halfway
through.

A save sends only the attributes and geometry that changed. A column added to
the dataset after the layer was loaded keeps its values, and so does a column
whose field you delete in the attribute table.

### How credentials are handled

This is the part that matters for data sovereignty:

- The API key is held **in memory for the session only**. It is not written to
  `localStorage`, and it is not written into the project file.
- A saved `.geolibre.json` records only the GeoLens **server URL** and **dataset
  id** for each layer. Sending that project to someone else does not send them
  the data or the key.
- On reopening a project, layers from **public** datasets re-mint their signed
  tile token automatically and render. Layers from **private** datasets stay
  blank until you reconnect in the plugin panel with a key you are entitled to.
- Signed vector tile tokens are short-lived HMAC tokens minted per dataset, and
  the plugin refreshes them before they expire.
- A private raster's API key is attached to **exactly** that raster's tile URL
  prefix and to nothing else, so a basemap, another plugin's tiles, or a second
  GeoLens server on the same origin never sees it.
- Deactivating the plugin drops every registered key, so a private layer stops
  rendering. The credential does not outlive the plugin.

## The two deployment patterns, compared

These are the two options raised in
[discussion #1807](https://github.com/opengeos/GeoLibre/discussions/1807), and
they behave quite differently.

### Pattern A: GeoLibre on the community server (recommended)

Serve the web build from the same VM and the same origin as the data, behind the
same SSO layer, as described above.

| Property | Result |
| --- | --- |
| Session cookies reach the data | Yes |
| CORS configuration needed | None |
| Private `?url=` projects | Work |
| Private tiles, COGs, GeoParquet, FlatGeobuf on your own host | Work |
| Data or tokens reaching a third party | None |
| Cost | You run and update one more container |

This is the pattern to choose when the requirement is that the data must reach
nobody but the users your own auth layer admits, and no third-party service
along the way.

### Pattern B: hosted GeoLibre, private data elsewhere

A user opens `https://web.geolibre.app/?url=https://community.example.org/project.geolibre.json`.

The project fetch and every layer fetch is now cross-origin, so:

- **Session cookies are not sent.** A URL gated by an SSO cookie returns the
  login page (or a redirect), and GeoLibre reports a fetch or parse error. There
  is no setting that changes this.
- **CORS must allow `https://web.geolibre.app`** on the data host, including any
  custom request header you rely on.
- **Credentials must therefore travel in the URL or in a header.** In practice
  that means a **signed, expiring URL** (an S3/MinIO presigned URL, a GeoLens
  signed tile URL, or your own HMAC scheme), because MapLibre's own tile requests
  cannot carry a custom header that GeoLibre has not been told about. The GeoLens
  plugin is the exception on the header path: it sends `X-Api-Key` on its API
  calls, and registers it for that dataset's raster tiles with the request
  headers GeoLibre adds to MapLibre tile requests (plugins can do the same with
  `setLayerRequestHeaders`).
- **Tokens in URLs leak** into browser history, proxy logs, referrer headers, and
  anything the user copies and pastes. Keep expiries short and scope each token
  to one dataset.
- Your data host still sees requests from the user's browser, and the third-party
  app origin still serves the code that reads it. If your governance rules say
  the data may not be handled by software served from outside the community
  server, this pattern does not satisfy them even though the bytes go directly
  from your server to the user's browser.

Pattern B is a reasonable fit for **semi-public** data (a published map with a
capability URL) and a poor fit for **sensitive** data. When in doubt, use pattern
A: the web build is a directory of static files, so hosting it costs very little.

## Private data without GeoLens

GeoLens is the recommended path because it adds a catalog, accounts, and
permissions. If you already have data serving infrastructure, these all work
against a private, authenticated, same-origin host:

- **Cloud-native files.** COG, PMTiles, FlatGeobuf, GeoParquet, and Zarr are read
  with HTTP range requests, so any static file server behind your auth layer
  works. Serve them from the same origin and the session cookie is sent with
  every range request.
- **OGC services.** WMS, WMTS, and OGC API Features endpoints on your own server
  are added from the Add Data menu.
- **PostGIS and saved view definitions.** On the desktop app, **Add Data → PostgreSQL/PostGIS** serves read-only vector tiles through a local [Martin](https://martin.maplibre.org/) tile server and loads editable tables through the Python sidecar's `/postgis` endpoints. For sidecar-backed PostGIS tables, operators can configure server-enforced **saved view definitions** (`GEOLIBRE_SAVED_VIEWS_FILE` or `GEOLIBRE_SAVED_VIEWS`) that enforce structured parameterized attribute predicates, WGS84 bounding-box or GeoJSON clip-polygon spatial filters (`ST_Intersects`), column allowlists, server capability restrictions, and **own-features-only** row scoping keyed on an editor-tracking creator column (with configurable exempt roles such as `supervisor` or `admin`). Both reads (`/postgis/read`) and writes (`/postgis/write`) enforce the view predicate on the server, and writes that target rows outside the view or would move a row outside the view are rolled back with HTTP 403. See [Server API: Saved view definitions](server-api.md#saved-view-definitions-sidecar-postgis) for the full schema and API.
  - **Security boundary:** Saved view definitions apply only to server-backed per-request layers (such as PostGIS tables served through the sidecar). Local files, embedded GeoJSON, DuckDB/SQL query layers, and files range-read directly by the browser (COG, PMTiles, MBTiles, Zarr) already live in or stream straight to the client and cannot be subset securely by a runtime filter; publish a physically derived subset for those formats instead. To prevent clients from omitting a view or switching to a broader saved view on the same table, enable `require_view` / `require_view_for_tables` (or `GEOLIBRE_POSTGIS_REQUIRE_VIEW=1`) and bind privileged views with `allowed_roles` / `allowed_users` plus caller authentication. Because the sidecar currently receives the libpq DSN from the client and does not hold database credentials itself, saved views are not a security boundary against a user who holds a direct DSN; enforce PostgreSQL roles and grants as well.
  - **Martin vector tiles:** Martin serves tiles directly from PostgreSQL tables, views, or tile functions rather than running sidecar runtime predicates per request. To publish a filtered tile layer in Martin, create a dedicated PostgreSQL `VIEW` or `ST_AsMVT` SQL function in the database and expose that view/function through Martin.
- **MBTiles and local files.** The desktop app reads local MBTiles, rasters, and
  vector files with no server at all, which is the simplest possible private
  workflow: download from the community server, analyze offline.
- **The sidecar.** If you enable the bundled Python sidecar, keep
  `GEOLIBRE_CONVERSION_ROOTS` pointed at exactly the directory you mounted, and
  leave `GEOLIBRE_POSTGIS_HOSTS` and `GEOLIBRE_MSSQL_HOSTS` unset unless you need
  those endpoints; SQL Server also requires a derived image with pyodbc and
  ODBC Driver 18 installed.
- **Self-hosted credential broker.** To share or embed maps backed by keyed
  upstream services without exposing API keys to browsers (and without depending
  on `share.geolibre.app`), set `GEOLIBRE_CREDENTIAL_BROKER` (a JSON array of
  route objects) or `GEOLIBRE_CREDENTIAL_BROKER_FILE` (path to a mounted JSON
  file) on the web container. Each entry binds an `id` at `/broker/<id>` and
  `/broker/<id>/` to an exact public HTTPS `upstreamBaseUrl`, injects a `header`
  or `query` credential from `credentialEnv` (recommended) or inline
  `credential`, and enforces a required `allowedOrigins` allowlist,
  `allowedMethods`, path-traversal checks, verified upstream TLS, blocked
  upstream redirects, and `rateLimitPerMinute` directly in nginx. Prefer
  `header` auth over `query` auth on container routes whenever the upstream
  supports it, because nginx error logs can record upstream query URLs on
  upstream failures. Secrets stay
  server-side; only the non-secret `/broker/<id>` route list is exposed to the
  app in `geolibre-runtime-config.js`.

## Reducing outbound requests

A private deployment usually also wants to minimize what the browser fetches from
the public internet. [Network Endpoints](network-endpoints.md) lists every host
by feature and says which are contacted at startup. The main ones are below; the
**Default provider** column is what each feature uses out of the box, and most
of them (geocoding and routing, for example) are contacted only when the feature
is used:

| Feature | Default provider | How to keep it internal |
| --- | --- | --- |
| Basemaps | OpenFreeMap / CARTO tiles | Use the Basemaps plugin's **custom style URL** and serve your own style plus a PMTiles basemap from your server, or use a blank background. Any HTTPS host is already allowed by the CSP; a plain `http://` host needs a CSP change. |
| Geocoding | Public Nominatim | Point it at a self-hosted Nominatim or Pelias (see [Data Integrations](user-guide/data-integrations.md#geocoding)). |
| Routing and isochrones | Public FOSSGIS Valhalla (`valhalla1.openstreetmap.de`) | Set `VITE_ROUTING_ENDPOINT` to your own Valhalla server. This covers Processing → GeoLibre Toolbox → Network and the **Drive time** / **Walk time** [quick actions](user-guide/map-controls.md#quick-analysis-from-a-clicked-point). It is read at build time, or per browser from Settings → Environment variables; the Docker image has no build arg or runtime variable for it. An HTTPS endpoint needs no CSP change. |
| Pointer elevation readout | Public Open-Meteo elevation API, whenever 3D terrain has no sample for the point | Leave the readout off (it is off by default), or decline the consent prompt GeoLibre shows before the first remote lookup — that is the gate the resolver checks. Enabling 3D terrain makes the remote call rare but does not rule it out, since a point terrain cannot answer still falls through. |
| Route Animation flight plan | Public Open-Meteo elevation API, for the ground under a plan while 3D terrain is on and the map is below zoom 11 | Plan with the map at zoom 11 or closer, or with 3D terrain off. |
| Python (Pyodide) vector engine | Loads Pyodide from jsDelivr | Set `VITE_PYODIDE_INDEX_URL` to a mirrored copy of the Pyodide distribution (at build time, or per browser in Settings → Environment variables). Serve the mirror from your own origin, or add it to the CSP `script-src`, which pins only the jsDelivr Pyodide path. |
| AI assistant | Off unless configured | Leave `GEOLIBRE_AI_URL` unset, or route it through your own proxy. |
| Project sharing | `share.geolibre.app` | `GEOLIBRE_SHARE_URL=off`, or your own [projects server](server-api.md). |
| Collaboration | Off unless configured | Leave `GEOLIBRE_COLLAB_URL` unset, or run `workers/collab-node` yourself. |
| Telemetry | None | GeoLibre collects no analytics or usage data. The hosted sites (geolibre.app, web.geolibre.app) run Google Analytics, but nothing you deploy does. The Docker image **cannot** turn it on: the `Dockerfile` declares no build argument for it, and the container's CSP does not allow `googletagmanager.com`. A build from source can, by setting `VITE_GEOLIBRE_GA_MEASUREMENT_ID` for `npm run build` with your own measurement ID; there is no runtime variable that enables it. See [Privacy Policy](privacy.md). |

## Deployment checklist

- [ ] GeoLens (or your own data host) running on the community VM, datasets
      private by default.
- [ ] GeoLibre web build served from the **same origin**, under a path such as
      `/gis`, built with the matching `GEOLIBRE_APP_BASE`.
- [ ] One TLS-terminating reverse proxy with your SSO layer in front of both.
- [ ] `GEOLIBRE_SHARE_URL=off` (or your own server) so nothing can be published
      externally by accident.
- [ ] Review the generated public `/deployment.json`; exercise denied sidecar
      routes and confirm they return 403.
- [ ] `GEOLIBRE_CONVERSION_ROOTS` confined, `GEOLIBRE_POSTGIS_HOSTS` and
      `GEOLIBRE_MSSQL_HOSTS` unset unless required, sidecar disabled if unused.
- [ ] Loopback `connect-src` allowances removed from the CSP.
- [ ] Basemap, geocoding, and Pyodide sources pointed at internal hosts if the
      deployment must not reach the public internet.
- [ ] A test with a **logged-out** browser: the app, the catalog, the tiles, and
      the `?url=` project should all be unreachable.

## Related pages

- [Getting Started: Run with Docker](getting-started.md#run-with-docker)
- [Server API](server-api.md) for self-hosting projects, accounts, and sharing
- [Collaboration](collaboration.md) for the self-hostable relay
- [Data Integrations](user-guide/data-integrations.md#self-hosted-catalogs)
- [Embedding & Sharing](user-guide/embedding.md)
- [Privacy Policy](privacy.md)
- [Network Endpoints](network-endpoints.md) for every external host, by feature
