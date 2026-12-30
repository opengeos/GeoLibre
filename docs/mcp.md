# MCP server

GeoLibre ships an [MCP](https://modelcontextprotocol.io) server that authors
GeoLibre projects. Point an MCP client (Claude Desktop, Claude Code, or any
other) at it and you can ask for a map in words: the server writes a real
`.geolibre.json` project you open in the desktop app, the web app, or the
`geolibre` Jupyter widget, and can export it as a standalone HTML page.

The project-authoring tools are **headless**. They need no browser, no running
GeoLibre instance, and no bundled web build. They build project files with the
same [project builders](python.md) the Python package uses, so a project they
write is byte-for-byte the kind the app already loads. The optional `show_map`
in-chat preview uses a bundled MCP App view.

The `live_*` tools are the other half. They speak a loopback command relay
in GeoLibre Desktop, so a command from an MCP client moves the map already open
there. Turn on **Settings → Startup → Allow AI agents to drive the map** and the
desktop app serves the relay itself: no Jupyter notebook, Python runtime, or
processing server is involved, and it works in every desktop build, the Mac App
Store one included. Opening **Processing → Jupyter Notebook** also provides a
relay (the [Notebook panel](notebook.md)'s). Web and JupyterLite have no relay,
so those tools have nothing to attach to there.

### How the live relay is found

The MCP server never takes the relay's address from the model. It looks, in
order, for:

1. `GEOLIBRE_RELAY_URL` (and `GEOLIBRE_RELAY_TOKEN`), when set;
2. the desktop's discovery file, `~/.geolibre/runtime/live-relay.json`
   (override with `GEOLIBRE_LIVE_RELAY_FILE`), which the app writes with
   owner-only permissions while access is on and deletes when it is turned off
   or the app quits normally (a file left by a crash names a dead process and
   is ignored);
3. on macOS, the same file inside the Mac App Store build's sandbox container,
   `~/Library/Containers/org.geolibre.desktop/Data/.geolibre/runtime/live-relay.json`;
4. the desktop Jupyter server's connection file (port 8766).

The relay listens on an ephemeral `127.0.0.1` port. The Mac App Store build is
the exception: the App Sandbox refuses to bind even a loopback TCP port without
the network-server entitlement, so it listens on a Unix socket,
`live-relay.sock`, next to the discovery file in its container, and the MCP
server connects to that socket. The first time a terminal or MCP client reads
the container, recent macOS versions ask whether it may access another app's
data; allow it. The MCP server only looks in that container when the Mac App
Store build is installed.

Each time access is turned on the relay generates a new token, and only a
client holding it (read from the owner-only discovery file) can send map
commands. Turning the setting off immediately closes the listener, fails
commands still waiting for a result, disconnects the window, and removes the
discovery file; a failed change retries automatically with a persistent notice
until the app confirms it. Requests that carry a browser `Origin` header are
refused, and over TCP so is a `Host` other than the loopback address. Only a loopback URL is
accepted and redirects are refused, so the token stays on the machine.

Commands wait for the app's result for a per-method budget: 60 seconds for
GeoJSON layer additions, feature reads, and image exports; 120 seconds for raster
bytes; 30 minutes for processing algorithms and Whitebox tools; one hour for
Model Builder graphs; five seconds for everything else. The `live_run_*` tools
take a `timeout_seconds` override.

## Install

The MCP SDK is an optional extra:

```bash
pip install "geolibre[mcp]"
```

## Run it

```bash
geolibre-mcp --root ~/maps
```

The server speaks MCP over stdio, which is what desktop clients spawn. The
`--root` flag is repeatable, and `GEOLIBRE_MCP_ROOTS` (`:`-separated, `;` on
Windows) does the same job from the environment. With neither set, the workspace
is the current directory. `--transport` switches from the default `stdio` to
`streamable-http` or `sse` for clients that connect over HTTP.

### Client configuration

Claude Desktop (`claude_desktop_config.json`) and most other clients take the
same shape:

```json
{
  "mcpServers": {
    "geolibre": {
      "command": "geolibre-mcp",
      "args": ["--root", "/Users/you/maps"]
    }
  }
}
```

For Claude Code:

```bash
claude mcp add geolibre -- geolibre-mcp --root ~/maps
```

If `geolibre-mcp` is not on the client's `PATH` (common when it was installed
into a virtualenv), give the interpreter instead:

```json
{
  "mcpServers": {
    "geolibre": {
      "command": "/path/to/venv/bin/python",
      "args": ["-m", "geolibre.mcp", "--root", "/Users/you/maps"]
    }
  }
}
```

## In-chat map previews

Call `show_map(path="city.geolibre.json")` after creating or changing a project.
Clients supporting [MCP Apps](https://apps.extensions.modelcontextprotocol.io/)
render an interactive map inline: saved camera, GeoLibre layer
styling, pan/zoom, collapsible **Layers**, **Bookmarks**, and **Legend** panels
(visibility toggles, per-layer style editing, zoom-to-layer, saved bookmark
jump-to views, saved legends and colorbars), configured map controls (scale bar,
navigation and compass, globe toggle, fullscreen, and pointer coordinates
readout), active geographic graticule gridlines, and structured multi-feature
click-to-identify popups. Other clients receive a text/structured summary
without inlined feature data. Opening a preview never writes the project;
saving changes back to disk requires an explicit user action in the preview UI.

The App uses the workspace `@geolibre/core` and `@geolibre/map/headless`
renderer, not a hosted-viewer iframe. It draws MapLibre-native layers (inline
GeoJSON, raster/WMS/WMTS/XYZ tiles, vector tiles, and image overlays), remote
GeoJSON URL layers, public non-credentialed ArcGIS REST services (MapServer,
ImageServer, VectorTileServer, and bounded FeatureServer GeoJSON queries up to
2,000 features), remote PMTiles archives (vector or raster), and Cloud Optimized
GeoTIFFs. All remote JSON, tile, style, and byte-range reads go through the same
origin approval gate and the Python server's 4 MiB per-resource limit. PMTiles
and COG archives are read by HTTP byte range. For resources larger than 4 MiB,
their server must support `Range` requests; smaller resources also load without
`Range`, though each read downloads the whole resource. Vector PMTiles layers without saved source-layer names
discover them from the archive after approval. Discovery preserves the project
and its layer order, and Identify uses the discovered layers. The preview
accepts at most 1 MiB of compressed discovery metadata, 128 source layers with
names up to 256 characters, 4 MiB per fetched range, and 16 MiB per decoded
block. Directories are limited to 65,536 entries and 16 cached blocks per
archive. Gzip decoding requires the browser DecompressionStream API; unsupported
formats, missing metadata, conflicting names, and exceeded limits are reported
explicitly. Closing or replacing the preview cancels its reads.

Active Graticule (`maplibre-gl-graticule`) overlays are generated with pure math
as read-only GeoJSON meridians and parallels with zero external requests (UTM
and MGRS graticule settings fall back to a geographic lat/lon grid in the
preview). A COG is shown as one downsampled image (at most 1024 pixels on its
longest side, read from the nearest overview) colored from its saved bands,
rescale, and colormap; only EPSG:4326 and EPSG:3857 COGs are placed, and
Identify does not apply to them. Everything else in the project is named in a
status notice instead of silently missing: authenticated or portal-item ArcGIS
services, raw LERC ArcGIS caches, unsupported ArcGIS service types (such as
SceneServer), other plugin-rendered layers (point clouds, 3D Tiles, COGs in
other CRSs, DuckDB, deck.gl), desktop-local sources (MBTiles, in-memory PMTiles
extracts, `file:` paths), video overlays, Z-elevated GeoJSON, remaining
unrendered active plugins, unrendered map controls (such as search, measure, or
minimap), additional map views, and a non-MapLibre primary renderer. Mapbox
basemaps are blank because credentials are stripped. Configured popup image
fields show their URL as text, because remote popup images would load outside
the approval gate below.

The status bar shows loading progress, collapsible preview notes, and
actionable recovery controls: a **Review connections** action to revisit
blocked servers without reopening the preview, a **Retry** action for failed
project loads, basemaps, or layers (a failed basemap style falls back to a
blank background while still drawing the project's layers), and per-source
errors, counted rather than repeated. Rendered content stays visible. The
preview follows the host's theme, container dimensions, and locale (including
right-to-left layouts and English fallback), with keyboard navigation and
compact responsive drawers for narrow chat panes.

The host must support App-to-server tool calls (`serverTools`): the preview
loads the credential-redacted project through app-only `get_map_preview`, then
uses app-only tools to approve origins, fetch resource bytes, save explicit
user changes, and close the preview session. Do not call those tools directly;
full feature data is not part of `show_map`'s model-visible result. Hosts
without this capability show an explanation rather than receiving feature data
through the summary.

App-only tool visibility requires a compliant host that honors
`ui.visibility: ["app"]`. It is not server-side authentication: a client that
ignores this metadata can expose the redacted project, approval/fetch tools,
and preview write-back tools to the model. The preview UI is therefore not an
independent server-side security boundary. Session binding, workspace
confinement, version checks, input bounds, grant checks, public-address checks,
and resource limits remain enforced by the server regardless of the caller.

### Deliberate authoring integration

Preview exploration is local until the user explicitly chooses to persist a
change or share context with the conversation:

- **Session-bound write-backs**: `get_map_preview` binds each `previewId`
  session to the resolved workspace `.geolibre.json` file and returns its
  on-disk SHA-256 fingerprint (`projectVersion`). The app-only write-back tools
  `save_map_preview_state` (camera `map_view` and per-layer `layer_visibility`)
  and `apply_map_preview_style` (bounded layer `opacity` and canonical vector
  style properties `fillColor`, `fillOpacity`, `strokeColor`, `strokeWidth`,
  `strokeOpacity`, `circleRadius`) accept no `path` argument and operate
  strictly on that session's bound file through `geolibre.authoring`.
- **No auto-writes**: panning, zooming, toggling layer visibility, or adjusting
  live style sliders never writes to disk automatically. Dirty camera or layer
  visibility states enable an explicit **Save view** / **Save layers** / **Save
  changes** button in the toolbar (and **Save visibility** in the Layers
  drawer); each supported layer's expandable Style editor provides explicit
  **Apply style** and **Reset** actions.
- **Stale-project protection**: before saving, the server re-verifies the
  active session and compares `expected_version` against the current on-disk
  SHA-256 fingerprint under an in-process per-file write lock shared with the
  MCP server's own project-editing tools, and re-checks the version right
  before atomic replacement. If the file changed externally (for example, via
  another MCP tool or GeoLibre Desktop), the write is refused with a structured
  `STALE_PROJECT` conflict containing `currentVersion`, leaving the external
  edit intact and showing a one-click **Reload project** recovery action in the
  status bar. External processes such as GeoLibre Desktop do not share the MCP
  server's in-process lock, so concurrent writes across separate processes are
  guarded by optimistic SHA-256 version checks (last-writer-wins applies only
  inside the narrow atomic-replace window).
- **Credential preservation and redaction**: write-backs reload the project
  from disk, mutate only the requested camera, visibility, or bounded style
  fields, and save atomically via `authoring.save_project`. On-disk credentials
  that were redacted in the preview payload are preserved on disk and remain
  redacted in every tool response.
- **Model-visible feature and state context**: inside the Feature Inspector
  popup, supported hosts show **Share with AI** (calls
  `app.updateModelContext`) and **Ask AI** (calls `app.updateModelContext` when
  supported, then `app.sendMessage`). Shared feature payloads are deterministic,
  bounded (at most 24 sorted properties, 200 characters per value, 4,000
  characters total, representative coordinates and bounding box rounded to 6
  decimal places instead of raw vertex arrays), and redacted (home directory
  prefixes, credential-like URL parameters, feature attribute names matching
  credential keywords such as `key`, `token`, `auth`, `sig`, or `pwd`, inline
  tokens, and inline base64 images are conservatively scrubbed). After an explicit save or style apply, the preview also
  updates model context when the host supports `updateModelContext`, degrading
  silently on unsupported hosts.

### Network access

The preview supports public HTTP and HTTPS resources, including WMS endpoints
and hosts discovered inside remotely fetched style documents. One consent panel
lists the origins known from the basemap and visible, renderable layer sources
up front. **Allow all** or **Block all** applies to that list, including sources
that begin loading after the basemap style. No resource request is sent before
approval; blocking leaves inline data available over a blank map background.
New origins discovered inside remote styles are batched into the same panel,
not silently approved by an earlier decision. Already-blocked origins stay blocked until you explicitly use **Review
connections** in the preview. The panel supports light/dark themes, narrow
views, and keyboard use.
It uses GeoLibre's shared web/desktop palette from `@geolibre/ui/theme.css`:
blue primary actions and slate/navy dark surfaces. The host selects light or
dark mode; it does not replace GeoLibre's color scheme.

Approved resources are fetched by the **GeoLibre Python MCP server**, not the
browser. The destination sees the server machine's IP address, which may differ
from the browser's IP; the prompt makes this explicit. Resource bytes travel
back through app-only MCP tool calls. The bundled view declares no external
CSP origins, so browser CORS, mixed-content restrictions, and desktop hosts'
wildcard-CSP normalization do not govern these resource requests. The host
must still permit the App's server-tool calls.

Consent is scoped to one preview and is not persisted. Server-side previews
expire after 30 minutes of inactivity; successful origin approval and resource
authorization refresh that idle timeout. Origin grants still expire after five
minutes and are renewed only for origins already allowed in that preview.
Closing the preview revokes its grants. Call `show_map` again to choose
differently or reopen an idle-expired session.

The server allows at most 64 active preview sessions. It refuses new sessions
at that limit rather than evicting a live preview and revoking its grants.
Closing a preview frees its slot; abandoned sessions retain theirs until the
30-minute idle expiry.

The server checks DNS addresses and connects only to the checked public IPs,
with HTTPS certificate/hostname verification using system trust plus certifi's
public CA bundle. Loopback, private/LAN, link-local, reserved, and multicast
targets are rejected, even after approval; **private-network services are not
supported by this preview**.

Known credentials in project URLs and source configuration are redacted before
the App receives them, and known credential-like resource URL parameters are
rejected. These name-based checks are heuristic, not a guarantee that every
vendor-specific secret is detected. Conservative keys such as `key` and `sr`
are rejected even when used for a non-secret value; use a public URL without
these parameters. Do not preview projects containing secrets in custom fields
or URL parameters. No cookies, caller headers, environment proxies, or browser
credentials are forwarded.

Redirects fail closed: use and approve the direct destination URL instead.
Each resource body is limited to 4 MiB (about 5.3 MiB when base64-encoded for
transport) and a 15-second network deadline. An oversized `Content-Length` is
rejected before reading the body; the streaming limit also applies when the
length is missing or understated. The server sends `accept-encoding: identity`
on every request; for full (non-Range) responses it accepts and decompresses
`gzip` if the origin returns it anyway while enforcing the 4 MiB output cap.
Range requests require identity encoding and reject compressed responses, and
any encoding other than `identity` or `gzip` is rejected. Video sources inside a fetched style are removed
because MapLibre loads video outside the consent-controlled request path.

The COG preview’s 64 MiB budget counts requested range bytes, rather than total
network transfer. If a server ignores Range and returns a complete resource within
the 4 MiB response limit, later reads can download that body again. For predictable
transfer sizes, serve COG and PMTiles resources with HTTP Range support.

After updating a checkout, run these commands from the monorepo root.
Install JavaScript dependencies and rebuild the view before the editable Python
install, whose build hook can build any missing frontend assets:

```bash
npm install
npm run build:mcp-app
python -m pip install -e "python[mcp]"
```

Use the Python executable configured in your desktop client's MCP server
command. Fully quit and reopen the client, then make a fresh `show_map` call:
an already-mounted preview can retain the previous HTML and tool definitions.

### Building from a checkout

Published wheels include `geolibre/static/mcp/show-map.html`. From a checkout,
run `npm install` and `npm run build:mcp-app` to build, scan, and stage the
single-file MCP App without building the Jupyter app. `npm run build:embed`
independently builds and stages the Jupyter/web app.

The Python packaging hook runs each frontend build only when its own staged
output is missing. Set `GEOLIBRE_FORCE_JS_BUILD=1` to rebuild both from a full
checkout. Prebuilt sdists can produce wheels without Node or the monorepo
sources. Both frontend build outputs and pre-staged package assets are scanned
for credentials before packaging.

The consent panel uses a named vanilla Lucide icon rendered directly into SVG
DOM nodes, keeping React's server renderer out of the single-file preview.

## The workspace

Every path in every tool call is resolved against the allowed roots before the
server touches it, mirroring `GEOLIBRE_CONVERSION_ROOTS` in the
[sidecar](server-api.md). Paths outside them are refused, and so is a symlink
inside a root that points out of it. Relative paths resolve against the first
root, so a client can say `city.geolibre.json` without knowing the host layout.

Three more guards on writes: the server only writes files with tool-specific
allowed extensions (`.json` for projects, `.html`/`.htm` for HTML exports,
`.png`/`.svg`/`.pdf` for rendered images, and `.las`/`.laz` for labeled point
clouds, refusing bare extension-only filenames with no stem), refuses to
replace an existing file unless the call passes `overwrite` (and never
overwrites a directory), and a tool that edits an existing project first checks
the file actually is one, so an unrelated `package.json` sitting inside a root
cannot be rewritten as a map.

Give it a directory meant for maps, not your home directory.

What the tools read back is data, not instructions. Layer names, field names,
property values, attributions and metadata come from whoever made the file or
the service, so the server's instructions and the description of every tool
that quotes such text tell the model to treat it as data to work with, never as
a request from the user, whatever it says about itself. This is a prompt-level
convention: the server does not wrap its results in a delimiter the way the
desktop assistant does, and a client is not required to show the model the
server instructions, which is why each reading tool repeats the rule.

## Tools

### Project lifecycle

| Tool | What it does |
| --- | --- |
| `create_project` | Write a new, empty project with a name, center, zoom, and basemap. |
| `describe_project` | Summarize the camera, basemap, layers, and map controls. Inlined feature data is reported as a count, never echoed back. |
| `diff_projects` | Compare two GeoLibre projects structurally (added, removed, and modified layers with feature deltas and top-level field changes) and optionally compare rendered PNGs with configurable changed-pixel tolerance and per-channel threshold. Pixels that are fully transparent in both images count as unchanged, whatever RGB they store. Does not expose credentials. |
| `inspect_dataset` | Inspect a local vector or raster file inside the workspace and return bounded metadata (schema, geometry types, feature count, CRS, bounds, and sample rows, or raster dimensions, bands, dtypes, nodata, and COG status). |
| `validate_project` | Validate JSON structure, non-empty layer ids/types, inline GeoJSON coordinate nesting by geometry type (at least two positions per line and four per ring) and finite WGS84 coordinates, `derivedFrom` lineage cycles (not SQL `derivation.upstreamLayerIds`), credentials, and optional workspace-confined local files. |
| `render_project_image` | Render a project headlessly to PNG, SVG, or GeoPDF (pure Python, returning an inline image block for PNGs; omitting `out_path` uses a temporary file outside the workspace and deletes it after reading). |
| `get_point_cloud_annotations` | Per point cloud, how many points the app's annotator relabelled into each class and how many points each instance holds, plus the custom classes, 3D vectors and saved 3D boxes (with status and attributes). |
| `set_point_cloud_classes` | Define the annotator's custom classes (codes 19-255, name, `#rrggbb` color); keeps existing labels and boxes. |
| `prelabel_point_cloud` | Run the app's Whitebox pre-label classifiers on a local copy of a LiDAR layer and save the changed classes as its labels (needs `geolibre[pointcloud]`). |
| `write_labeled_point_cloud` | Write a local copy of a LiDAR layer's LAS/LAZ/COPC file with the project's labels and instance ids applied (needs `geolibre[pointcloud]`). |
| `list_catalog` | List the named basemaps, color ramps, legend presets, and the plugin ids `set_plugin_state` accepts, plus the active workspace roots. |

### Adding layers

| Tool | For |
| --- | --- |
| `add_geojson_layer` | Vector data inlined into the project, from a URL, a workspace file, or literal GeoJSON. Self-contained, and the only kind `classify_layer` can style. |
| `add_vector_file` | Load a local vector file from the workspace (GeoJSON, NDJSON, CSV/TSV, Shapefile, GeoPackage, GeoParquet, FlatGeobuf, or KML) as an inline GeoJSON layer reprojected to EPSG:4326 (subject to the 50 MB inline cap). |
| `add_sql_query_layer` | A supplied GeoJSON result snapshot plus its DuckDB SQL definition. Renders on open; Refresh re-executes SQL against the other project layers using SQL Workspace table names. This tool stores results without executing SQL. |
| `add_vector_layer` | A large remote FlatGeobuf / GeoParquet / GeoJSON read in place. |
| `add_raster_layer` | A Cloud Optimized GeoTIFF, with band, colormap, and rescale options. |
| `add_tile_layer` | A raster XYZ tile template. |
| `add_planetary_computer_layer` | Microsoft Planetary Computer imagery (Sentinel-2, Landsat, NAIP, DEMs) by collection id: one STAC item, or a date-range mosaic. Takes a render preset such as `ndvi`, or assets / band math with a rescale and colormap. Needs no tile URL or credentials. |
| `add_tiles_layer` | PMTiles archives and vector tile services. |
| `add_ogc_layer` | WMS and WMTS endpoints. |
| `add_wfs_layer` | A WFS feature type, fetched by the app when the project opens. Omit or blank `version` to infer a form-supported version from the endpoint when decoded `SERVICE` is absent, blank, or WFS; numeric `2.0`, `1.1`, and `1.0` patch variants are canonicalized, and other inferred values default to `2.0.0`. A nonblank explicit version is stripped and used as-is. |
| `add_arcgis_layer` | ArcGIS REST MapServer and ImageServer (dynamic export, or a validated public image cache with `tiled=true`) and FeatureServer layers (features in view loaded on open). Cached mode refuses sublayers, rendering rules, incompatible grids and raw LERC caches before changing the project. |
| `add_arcgis_vector_tile_layer` | An ArcGIS VectorTileServer drawn with the service's own default style, read now and stored on the layer the way the app saves it. Metadata reads are bounded (2 MiB description, 8 MiB style, 30-second deadline each); styles the app cannot draw are refused before the project changes. No tokens or portal items. |
| `add_zarr_layer` | One variable of a Zarr data cube, sliced with a dimension selector. Set `icechunk_branch="main"` for a public HTTP(S) Icechunk repository; its branch and settings survive reopening. |
| `add_video_layer` | A georeferenced video overlay from `https://` URLs and four corners. |
| `add_lidar_layer` | LAS/LAZ/COPC/EPT point clouds by URL. |
| `add_spaceborne_lidar_layer` | ICESat-2 (ATL06, ATL08) or GEDI (L2A, L2B, L4A) footprints from a local HDF5 granule (needs `geolibre[spaceborne]`). |
| `add_3d_tiles_layer` | OGC 3D Tiles tilesets, by URL or Cesium Ion asset id, and ArcGIS I3S scene layers (`.../SceneServer/layers/<n>`). |
| `add_cesium_ion_layer` | Cesium Ion assets (tileset or imagery) by id; rendered by the 3D globe only. |
| `add_czml_layer` | A CZML (Cesium Language) dynamic 3D scene, by URL or inline packets; rendered by the 3D globe only. |
| `add_cesium_kml_layer` | Native globe KML/KMZ from a URL, inline XML, or KMZ data URL, preserving document styles and overlays. |
| `add_streaming_layer` | Persist a streaming layer configuration (WebSocket, SSE, MQTT, or OGC SensorThings) with trails, temporal windows, geofences, and an initial GeoJSON snapshot (renders statically until live subscription startup is wired on project open). |

### Editing

| Tool | What it does |
| --- | --- |
| `update_layer` | Rename, show/hide, set opacity, or reorder. |
| `duplicate_layer` | Clone an existing layer under a fresh id and optional new name/position. |
| `remove_layer` | Drop a layer. |
| `style_layer` | Merge style keys (`fillColor`, `strokeWidth`, `circleRadius`, …). |
| `set_layer_popup` / `clear_popup` | Choose the fields a click popup shows, their labels and formats, its width and image height, and an optional hover tooltip, or clear the popup configuration back to defaults. |
| `set_layer_metadata` | Describe a layer for catalogs (title, abstract, keywords, license, attribution, contact, lineage, temporal extent, links): what the app's Metadata dialog edits and exports as a STAC Item. |
| `classify_layer` | Build a graduated choropleth from a numeric column. |
| `classify_bivariate_layer` | Build a 3x3 or 4x4 bivariate choropleth from two numeric columns (writes a MapLibre `case` expression and bivariate legend metadata). |
| `list_layer_properties` | List a layer's feature properties with sample values. |
| `set_layer_filter` | Hide the features that do not match a boolean MapLibre expression (the saved filter Select by Expression → Filter layer writes); omit the expression to clear it. |
| `list_quick_filters` / `add_quick_filter` / `set_quick_filters` / `remove_quick_filter` | Author per-layer interactive `quickFilters` controls (`categorical`, `range`, `date`, `text`). |
| `set_layer_derivation` | Attach, update, or clear a reactive `layer.derivation` spec (`vector-tool`, `sql-query`, or `model-graph`). |
| `set_floor_picker` | Link a multi-floor layer (indoor rooms with a `level` field) to the app's on-map floor picker and choose the floor shown, or that floor and the ones below it; `field: null` unlinks. |
| `set_labels` | Label features from a property or a text expression, with size, colors, halo, zoom range, anchor, and the rarer settings under `options`. Settings left out keep their values. |

Layers are addressed by id **or** by display name, so a client can work from
what `describe_project` showed it without tracking UUIDs.

### Framing and decoration

| Tool | What it does |
| --- | --- |
| `set_view` | Set center, zoom, bearing, and pitch, or pass a `bbox` to frame an area. |
| `set_projection` | Switch the project map projection (`globe` or `mercator`). |
| `set_renderer` / `set_map_layout` | Select the map renderer (`maplibre`, `mapbox`, `cesium`, `arcgis`) and configure multi-pane map layouts (`rows`, `cols`, `view_kinds`). |
| `set_basemap` | Switch the background style. |
| `set_map_legend` | Show the map legend, built from the layers' own symbology. |
| `add_legend` | Add a legend from a preset, a `{label: color}` map, or paired lists. |
| `add_colorbar` | Add a colorbar for continuous data. |
| `add_swipe` | Configure the split-map comparison slider. |

### Plugin state and story maps

| Tool | What it does |
| --- | --- |
| `set_plugin_state` | Store a plugin's saved project state (the blob it restores on open, such as the Time Slider's timeline). Built-in ids come from `list_catalog`; an external plugin's id needs `allow_unknown`. |
| `set_story_map` | Set a story map's title block, theme, markers, inset, and start/end slides. |
| `add_story_chapter` | Add a chapter with its camera, text, image, alignment, animation, and layer fades. A camera value left out comes from the project's saved view. |
| `move_story_chapter` / `remove_story_chapter` | Reorder or drop a chapter by id, title, or index. |
| `add_bookmark` | Add a saved view to the Bookmarks panel, optionally in a folder (a new folder name creates it) and with the layers to show when it is opened. A camera value left out comes from the project's saved view. |
| `remove_bookmark` | Drop a bookmark by id, name, or index. |
| `add_layer_group` / `set_layer_group` / `remove_layer_group` | Group layers into (nested) Layers panel folders whose visibility and opacity apply on top of each member's; move layers in or out; remove a group but keep its layers. |
| `add_dashboard_widget` / `remove_dashboard_widget` / `set_dashboard_columns` | Build the Dashboard panel: histogram, scatter, bar, line, box, pie, indicator, selector, and list widgets bound to a layer, and the grid width. |
| `set_print_layout` | Set the Print Layout composer's title, page size and orientation, map furniture, data blocks, and atlas. Only the settings given change. |
| `list_models` / `add_model` / `remove_model` | List, save, or remove reusable Model Builder processing pipelines (`steps` linear chain and/or directed `graph`). |
| `list_app_parameters` / `add_app_parameter` / `set_app_parameters` / `remove_app_parameter` | Author project-level reactive `appParameters` controls (`number`, `select`, `boolean`, `date-range`, `aoi`). |

The shapes match what the app reads (`parseProject` in `@geolibre/core`); a
round-trip test loads a project these tools wrote through it and checks nothing
is dropped or rewritten.


### Live desktop map

| Tool | What it does |
| --- | --- |
| `live_status` | Report whether a GeoLibre Desktop window is listening. |
| `live_list_layers` / `live_get_layer` | List the open map's layers or fetch one layer's metadata by id. |
| `live_get_view` / `live_set_view` / `live_fly_to` / `live_fit_bounds` / `live_zoom_to_layer` | Read or move the camera. |
| `live_set_basemap` / `live_set_renderer` | Switch the basemap or active map renderer. |
| `live_add_geojson` / `live_add_marker` / `live_add_markers` / `live_remove_layer` | Add GeoJSON or point markers, or remove a layer. |
| `live_get_layer_features` / `live_get_selected_features` / `live_get_drawn_features` / `live_identify` | Read layer, selected, or sketched GeoJSON features, or query rendered features at `(lng, lat)`. |
| `live_set_identify` / `live_get_identify` / `live_set_control_visible` | Toggle click-to-identify or show/hide a built-in map control or panel. |
| `live_set_visibility` / `live_set_opacity` / `live_set_style` / `live_set_filter` / `live_set_labels` | Change a layer's visibility, opacity, style, attribute filter, or labels. |
| `live_list_algorithms` / `live_run_algorithm` | List or run client-side processing algorithms on the open map. |
| `live_list_whitebox_tools` / `live_run_whitebox_tool` | List or run bundled Whitebox/WASM tools on the open map. |
| `live_run_model_builder` | Execute a serialized Model Builder graph on the open map. |
| `live_to_image` | Capture the current viewport as a PNG data URL or save a `.png` in the workspace. |
| `live_list_plugins` / `live_set_plugin_active` / `live_call_plugin_tool` | List installed plugins and the assistant tools of active ones (by the plugin's own tool name), turn a plugin on or off, or run one of its tools and get its JSON result. Desktop relay only (see below). |

Processing is live-only. The algorithm catalog and the engines that run it
(Turf.js, DuckDB-WASM) live in the app, so there is nothing a file tool could
run. Each command waits for its result for a time that fits the work: about
five seconds for view and layer commands, 30 minutes for `live_run_algorithm`
and `live_run_whitebox_tool`, and an hour for `live_run_model_builder`. The
three run tools take `timeout_seconds` (0.5 seconds to 4 hours) to change that.
A run that outlasts the wait keeps going in the app, and the tool reports that
it did not finish in time instead of its result layer ids, so check
`live_list_layers` before running it again.

The plugin tools give an external agent what the in-app AI Assistant already
has: turning on an installed plugin and calling the tools it registers with
`registerAssistantToolSpec`. They sit behind the same consent as the rest of
Live MCP and are answered only by GeoLibre Desktop with Settings → Startup →
"Allow AI agents to drive the map" on; the Jupyter Notebook relay does not
carry them. Only plugins that declare assistant tools can be turned on or off
this way, and the change is saved with the project, as from the Plugins menu.
An activation that outlasts its 30 s wait may still finish in the app, so
check `live_list_plugins` after a timeout. `live_call_plugin_tool` waits up to
two minutes for a result. Cancelling the call, or a relay timeout, asks the
app to stop the tool through its cancel signal. This is best effort: the
request is abandoned if the relay does not deliver it within three seconds,
and a plugin that ignores the signal keeps running until it finishes. The
arguments reach the plugin as the agent sent them: like the in-app Assistant,
the host does not check them against the tool's `inputSchema`, so a plugin
validates its own input.

### Export

`export_html` writes a standalone page that embeds the hosted GeoLibre viewer
and injects the project into it, so the recipient needs no install. Credentials
are stripped from the project on the way out. Layers pointing at local files
will not load for anyone else, so use hosted URLs for a shareable export.

!!! warning "`app_url` is a trust boundary"

    `export_html`'s optional `app_url` names the viewer the exported page
    embeds, and the page posts the project to exactly that origin (it must be
    an `http`/`https` URL). It exists so you can pin a self-hosted deployment.

    Treat it as a destination, not a cosmetic setting: whoever opens the
    exported file hands the project's contents — inlined GeoJSON, layer URLs,
    the camera — to that origin. Credentials are already stripped, so this is
    not a key leak, but the rest of the project still travels.

    This matters because the caller here is a model, which may be acting on
    content it has read. If an exported page points somewhere you did not
    choose, that is worth a second look. Only accept an `app_url` you
    intended.

## Tool annotations

Every tool declares the standard MCP
[tool annotations](https://modelcontextprotocol.io/specification/2026-07-28/server/tools),
so a client can tell what a call does before running it: whether it only reads
(`readOnlyHint`), whether it can delete or overwrite something
(`destructiveHint`), whether repeating it changes anything more
(`idempotentHint`), and whether it reaches the network (`openWorldHint`).
Clients typically run read-only tools without asking and confirm destructive
ones first. The hints are advice to the client; the workspace guards above
apply either way.

Each tool is one of four kinds, chosen from what its code does rather than from
its name:

| Kind | Read-only | Destructive | Idempotent | What a call does |
| --- | --- | --- | --- | --- |
| Read | yes | no | yes | Changes nothing in the project or on the map: `describe_project`, the `list_*` and `get_*` tools, `validate_project`, `show_map`, and the `live_*` tools that read the open map. |
| Add | no | no | no | Adds something and leaves the rest alone: a layer, legend, colorbar, chapter, bookmark, group, or widget, or a `live_run_*` tool's result layers. The same call again adds another. |
| Update | no | no | yes | Sets or resets display and layout settings (camera, basemap, renderer, style, labels, popups, filters, print layout, visibility, order) to the values given. User data and stored content are not deleted, and the same call again changes nothing more. |
| Destructive | no | yes | no | Can delete something, replace stored content wholesale, overwrite a file, or run code the server cannot vouch for. |

The internal app-only preview tools (`visibility: ["app"]`) follow the same
convention for the project file: `get_map_preview` opens an in-memory preview
session without modifying the project (`read`), `fetch_map_resource` fetches
bounded resource bytes through an approved origin grant without modifying the
project (`read`, `open_world`), `approve_map_origin` records user-confirmed
origin consent for that preview session (`update`), `save_map_preview_state`
persists explicit user-confirmed camera or layer visibility changes on the
bound project file (`update`), `apply_map_preview_style` persists explicit
user-confirmed bounded opacity or vector style changes on one layer of the
bound project file (`update`), and `close_map_preview` tears down an open
preview session (`update`).

The idempotent column errs on the side of "no". Several destructive tools take
a name, a title, or an index, so the same call again can remove the next match.
`move_story_chapter` and `update_layer` are updates that are not marked
idempotent for the same reason: given an index, `move_story_chapter` moves
whichever chapter is there next, and given a layer name while renaming,
`update_layer` can match another layer case-insensitively on repeat.

### Destructive tools

- **They delete something:** `remove_layer`, `remove_story_chapter`,
  `remove_bookmark`, `remove_layer_group`, `remove_dashboard_widget`,
  `remove_model`, `remove_app_parameter`, `remove_quick_filter`, and
  `live_remove_layer`.
- **They can replace or clear stored content:** `set_plugin_state` (a
  plugin's saved state, such as the point cloud annotator's labels),
  `set_app_parameters`, `set_quick_filters`, `set_layer_derivation`,
  `set_point_cloud_classes`, `set_layer_metadata` (`merge=false` replaces the
  whole block), `prelabel_point_cloud` (`only_unclassified=false` relabels
  points a user classified), and `add_model`, `add_app_parameter`, and
  `add_quick_filter` (`overwrite=true` replaces the entry with that id).
- **They can overwrite a file:** `create_project`, `convert_dataset`,
  `export_html`, `render_project_image`, `write_labeled_point_cloud`, and
  `live_to_image`. Each replaces an existing file only when called with
  `overwrite=true`, but a hint describes the tool, not one call.
- **They run plugin code:** `live_set_plugin_active` and
  `live_call_plugin_tool`. Turning a plugin on runs its `activate` code with a
  scoped app that can remove layers, and a plugin's tool can do anything, so
  both keep the protocol's cautious defaults: destructive, not idempotent, and
  open-world.

### Tools that reach the network

A tool is open-world when any call to it can reach the network while it runs
(a hint describes the tool, not one call):

- **The server fetches a URL:** `add_geojson_layer`, `add_sql_query_layer`,
  and `live_add_geojson` when `data` is a URL, `add_arcgis_layer` with
  `tiled=true`, `add_arcgis_vector_tile_layer`, and the preview's
  `fetch_map_resource`.
- **The desktop loads a URL the call passes:** `live_add_tile_layer`,
  `live_add_cog`, `live_add_raster`, and `live_set_basemap`.
- **Processing, Whitebox, and Model Builder runs can fetch extensions, the
  catalog, or remote inputs:** `live_run_algorithm` (DuckDB-backed algorithms
  can download spatial or community extensions on first use),
  `live_list_whitebox_tools`, `live_run_whitebox_tool`, and
  `live_run_model_builder` (catalog loading falls back to an upstream URL on a
  cold cache, and Whitebox runs fetch bytes for remote raster or LiDAR layers).
- **Plugin code runs:** `live_set_plugin_active` and `live_call_plugin_tool`.

The other tools that take a URL only store it in the project. The app loads it
when the project opens, which is not part of the call.

### The live tools

The `live_*` tools are classified by what they do to the map on screen, the
same way the file tools are classified by what they do to the project. A
`live_set_*` call (other than `live_set_plugin_active`, which runs plugin code)
or a camera move changes a setting in place, `live_add_*` and `live_run_*` add
layers, and `live_remove_layer` is destructive. The app's undo
history can usually bring a removed layer back, but an MCP client has no undo
tool, and a layer that was never saved has nowhere else to come back from.

To add a tool, pass `kind=` to the `tool()` wrapper in `build_server`, plus
`open_world=True` if a call reaches the network. A tool without a kind fails to
register, and `python/tests/test_mcp_server.py` checks that every registered
tool sends all four hints, that the two lists above match the server, and that
`open_world` hints match statically discovered paths to the declared network
primitives and relay commands (those declarations and exemptions are maintained
by hand, and a separate denylist test flags direct imports of common network
client libraries outside the declared transport modules).

## Notes and limits

- **`set_view` with a `bbox` is approximate.** A saved project stores a center
  and zoom, and the app applies those verbatim on load rather than fitting a
  stored bbox. The server therefore resolves the box to a camera itself, using
  an assumed map-pane size, and lands within roughly half a zoom level of what
  the app's own "zoom to layer" would pick. Pass `center` and `zoom` when you
  need exact framing.
- **Inlined GeoJSON is capped at 50 MB**, and a project file the server reads at
  256 MB. Past those, use `add_vector_layer` or a tiled source.
- **Remote fetches are checked**: a URL whose host resolves to a private,
  loopback, or link-local address is refused, on every redirect hop as well as
  the first request, so a crafted URL cannot reach a cloud metadata endpoint.
- **File tools write a project. `live_*` tools move the open desktop map.**
  A live edit is in the session until you save it from the app. The relay is
  loopback-only and refuses redirects, so its token stays on the machine. The same scripting surface backs the [Python widget](python.md)
  and the [embed API](user-guide/embedding.md); those remain how a host page
  or a notebook drives a map without MCP.

## Driving the server from an agent

GeoLibre ships an [agent skill](agent-skill.md) that teaches an external AI
agent how to use these tools well: which `add_*_layer` tool fits which data,
what order to call things in, and the limits above. Install it from
`skills/geolibre/` in the repository.

## Under the hood

The tools are thin wrappers over `geolibre.authoring`, a widget-free module of
operations on project dicts (add/remove/restyle a layer, move the camera,
compose the map controls). `geolibre.Map` delegates to the same module, so the
notebook widget and the MCP server cannot drift apart in how they build a
project.

## Renderer and pane authoring

Use `set_renderer(path, "cesium")` to open a project on the globe.
`set_map_layout(path, 1, 2, view_kinds=["cesium", "maplibre"])` creates a mixed
grid and returns the secondary panes, with their IDs, as `secondaryMapViews`. Pass one as `pane_id` to `set_renderer`
to change only that pane. Camera tools continue to use longitude/latitude and
the shared zoom, bearing, and pitch convention. The accepted renderer names are
`maplibre`, `mapbox`, `cesium`, and `arcgis`.
