# GeoLibre Roadmap

## v0.1: Map viewer and GeoJSON

- [x] Tauri + React + MapLibre shell
- [x] GeoJSON load, layer panel, style panel
- [x] Attribute table (basic)
- [x] Processing UI with local algorithms
- [x] Plugin interface + sample plugins

## v0.2: Project persistence

- [x] `.geolibre.json` save/open
- [x] In-session recent project tracking
- [x] Feature highlight from attribute table
- [x] Optional zoom to selected feature
- [x] Recent projects UI and persistence

## v0.3: Cloud-native formats

- [x] GeoParquet import through DuckDB-WASM
- [x] FlatGeobuf import through DuckDB-WASM and URL-based Components plugin panel
- [x] PMTiles through Components plugin
- [x] COG and GeoTIFF raster rendering
- [x] Zoom to layer for GeoJSON and source-bounds-aware layer types

## v0.4: DuckDB Spatial

- [x] DuckDB-WASM integration
- [x] `INSTALL spatial` / `LOAD spatial`
- [x] Shapefile, KMZ/KML, GeoPackage, GeoParquet, FlatGeobuf, GML, and related vector import paths

## v0.5: Advanced Add Data and plugin-backed layers

- [x] Add Data dialogs for XYZ, WMS, vector files, GeoJSON URLs, vector tiles, raster tile templates, COG and GeoTIFF rasters, MBTiles, and ArcGIS layers
- [x] MapLibre Components plugin with FlatGeobuf, PMTiles, Zarr, LiDAR, and Gaussian splat panels
- [x] Desktop MBTiles metadata and tile reads through Tauri commands
- [x] Plugin control position controls in the Plugins menu
- [x] Layer control integration for GeoLibre-managed layers

## v0.6: Project access, web embeds, and expanded integrations

- [x] Persistent recent projects with desktop file recents and URL-backed web recents
- [x] Separate Open Project from File and Open Project from URL flows
- [x] Browser demo query options for compact layout, icon-only toolbar, and hidden panels
- [x] PostgreSQL layer workflow through desktop Martin server integration
- [x] STAC search workflow for adding catalog-backed raster layers
- [x] Esri Wayback, GeoAgent, GeoEditor, Street View, and Swipe plugin integrations

## v0.7: Add Data expansion, identify, settings, and processing

- [x] GPX loading from URL or local file, with selectable waypoint, track, and route layers
- [x] Delimited text loading from URL or local file using longitude and latitude fields
- [x] WFS GetFeature loading through the Add Data dialog
- [x] WMS GetFeatureInfo identify support with hardened popup handling
- [x] Whitebox toolbox backed by a managed Python sidecar
- [x] Inline attribute editing, horizontal table scrolling, and scrollable identify popups
- [x] Settings dialog for map preferences and runtime environment variables
- [x] Plugin state persistence in project files
- [x] Default GeoJSON sample URL and larger identify popup
- [x] Local raster file loading fix
- [x] Large-file pre-commit guard

## v0.8: Viewer, desktop packaging, plugins, and dynamic layers

- [x] Cloudflare Worker viewer served from `web.geolibre.app`
- [x] Browser demo links updated to the production viewer
- [x] GPX drag-and-drop split into named waypoint, track, and route layers
- [x] Vector layers reprojected to EPSG:4326 on load
- [x] Desktop About dialog update check
- [x] Dynamic external plugin zip loading from the app data plugins directory
- [x] Safe fallback for `crypto.randomUUID` in non-secure contexts
- [x] External plugin manifest support with `plugin.json`
- [x] 3D Tiles layer support through `maplibre-gl-3d-tiles`
- [x] 3D Tiles restoration when reopening projects
- [x] GeoParquet panel DuckDB startup fix
- [x] MSIX desktop packaging and cleaner build output
- [x] External native GeoJSON layers registered from local directories
- [x] Raster basemaps registered as external native layers
- [x] Text marker labels rendered on GeoJSON layers
- [x] Manual and automatic refresh for WFS and GeoJSON URL layers
- [x] Multiple DuckDB SQL query-result layers
- [x] Desktop diagnostics panel and improved diagnostics/status bar contrast
- [x] Toolbar toggles for Colorbar, Legend, and HTML panels

## v0.9: Data integrations, processing, and menu reorganization

- [x] SQL Workspace for running DuckDB Spatial SQL against loaded layers, local files, and remote URLs, with sample queries, query history, and adding results to the map or exporting them
- [x] Planetary Computer panel for browsing and loading STAC data
- [x] Earth Engine panel for browsing and loading datasets
- [x] Overture Maps plugin for loading Overture data themes
- [x] Time Slider plugin for animating time series raster and vector data, powered by `maplibre-gl-time-slider`
- [x] Web Services menu with four federal data plugins
- [x] Add Raster Layer powered by the `maplibre-gl-raster` plugin
- [x] Add Vector Layer powered by the `maplibre-gl-vector` plugin
- [x] Identify, selection, and attribute table support for DuckDB layers
- [x] Conversion menu under Processing for Vector to GeoParquet/FlatGeobuf/PMTiles, CSV to GeoParquet, and Raster to COG, backed by a hardened conversion sidecar with a path allowlist
- [x] Vector menu under Processing with common geometry tools (buffer, centroids, convex hull, dissolve, bounding box, simplify, clip, intersection, difference, union) running client-side with Turf.js, plus an optional GeoPandas sidecar engine
- [x] Raster menu under Processing with common raster tools (hillshade, slope, aspect, reproject, resample, clip by extent, clip by mask layer, polygonize, contour) backed by a rasterio sidecar, path in and path out
- [x] Drag and drop vector and GeoTIFF/COG raster files onto the map to add them as layers
- [x] Whitebox batch tools run against a selected input directory
- [x] Controls menu with Measure, Bookmark, Minimap, and View State tools
- [x] Print menu backed by `PrintControl`
- [x] Project menu consolidating New, Open, Save, and Save As
- [x] Layout settings with per-panel visibility toggles
- [x] Insert before dropdown for placing layers in the stack
- [x] Component panels persisted and controls reset on new project
- [x] Plugins can declare and handle URL query parameters
- [x] `maponly` query parameter for chrome-free map embeds
- [x] `theme` query parameter to set the initial light/dark theme for embeds
- [x] Docker support for the browser app
- [x] `VITE_DUCKDB_SPATIAL_EXTENSION_PATH` for offline spatial extension loading

## v1.0: Processing pipelines, external plugin system, and stable prototype

- [x] GDAL / Rasterio / GeoPandas pipelines
- [x] Buffer, reproject, and export GeoJSON processing tools
- [x] Expanded WhiteboxTools coverage
- [x] External plugin package distribution workflow
- [x] Plugin marketplace / registry design (see [Plugin marketplace and registry](#plugin-marketplace-and-registry-design))
- [x] Plugin marketplace MVP: curated registry plus browse and install UI
- [x] Plugin update (in-place re-fetch) and uninstall with confirmation
- [x] Project menu Share action that uploads to share.geolibre.app using a personal API token
- [x] Python package (`geolibre`) for Jupyter notebooks: embeds the full app as an [anywidget](https://anywidget.dev) with a leafmap-style API (`add_geojson`, `add_tile_layer`, `add_cog`) and two-way `.geolibre.json` project sync
- [x] Performance tuning and test suite
- [x] Cross-platform installers
- [x] Documentation and tutorials

## v1.1: Vector styling, attribute table management, and atmosphere effects

- [x] In-browser GeoPandas engine for the Vector tools via Pyodide (no server, same results as the optional sidecar)
- [x] Host deck.gl exposed to external plugins via `app.getDeckGL()`, so plugins render on the shared instance instead of bundling their own copy
- [x] Style panel support for Add Vector Layer (`maplibre-gl-vector`) layers, including single, categorized, graduated, and expression symbology applied to the control's native layers
- [x] Rename layers from the layer panel by double-clicking the name or from the layer actions menu
- [x] Open attribute table and Export actions added to the layer actions menu
- [x] Manual and automatic (timed) refresh extended to Add Vector Layer URL layers
- [x] Attribute table column management: rename, delete, hide/show, and reorder fields, persisted with the project
- [x] Atmospheric Effects plugin: deep-space backdrop, parallax starfield, comets, and a globe atmosphere halo at low zoom (toggled from the Controls menu)
- [x] conda-forge install instructions and a video tutorial in the documentation
- [x] MIT license
- [x] CSP allowance for `cdn.jsdelivr.net` so DuckDB-WASM loads its bundles in the browser build

## v1.2: New data sources, attribute analytics, routing, and platform polish

- [x] OpenStreetMap PBF file loading parsed in-browser with osmix
- [x] Cloud-Optimized NetCDF/HDF layers loaded via kerchunk references
- [x] Authenticated 3D Tiles tilesets via custom request headers
- [x] Georeferenced video overlay layers
- [x] Deck.gl Layer builder for composing deck.gl overlays from uploaded files and remote URLs
- [x] In-browser PostGIS SQL engine via PGlite, alongside the DuckDB Spatial SQL Workspace
- [x] Attribute table add-field and field-calculator tools
- [x] Attribute table Charts panel (histogram, scatter, bar, line, box)
- [x] Spatial join added to the Vector tools
- [x] Select by value and Select by location tools
- [x] H3 tools to create hexagonal grids and bin points into H3 cells
- [x] Point heatmap renderer and clustering, including for Add Vector Layer point layers
- [x] Directions plugin for interactive routing via `maplibre-gl-directions`, with a one-time privacy notice before enabling it
- [x] Undo/redo for layer and style operations
- [x] Command palette (`Ctrl`/`Cmd` + `K`) and global keyboard shortcuts with a `?` cheat sheet
- [x] Print layout composer with PNG and PDF export
- [x] Installable, offline-capable Progressive Web App (PWA) build
- [x] Internationalization framework (react-i18next) with extracted string catalogs and a `?locale`/`?lang` embed language parameter
- [x] Accessibility pass with axe checks across key screens
- [x] App, section, and plugin React error boundaries
- [x] Playwright end-to-end smoke tests and a CI job
- [x] Expanded Python `Map` API covering more Add Data layer types
- [x] CDN-loaded PGlite/PostGIS to shrink the Jupyter wheel and the desktop binary

## v1.3: Analysis depth, real-time collaboration, story maps, scripting, and an AI assistant

- [x] Spatial Statistics toolbox under Processing
- [x] Vector tools: Smooth, Regular grid, and Voronoi/Delaunay
- [x] IDW / kriging interpolation (point layer → continuous raster surface)
- [x] Attribute (table) join vector tool, joining a table's fields by a matching key
- [x] Raster analysis tools: zonal statistics, raster calculator, reclassify, mosaic, and focal statistics
- [x] Client-side raster processing fallback that runs in the browser when the Python sidecar is unavailable
- [x] Single-band pseudocolor with classification and RGB band combination for raster styling
- [x] Batch run and model/pipeline chaining for processing tools
- [x] Network analysis: isochrones, service areas, and origin–destination cost matrices
- [x] Collapsible layer groups/folders in the layer panel
- [x] glTF/GLB 3D model layers placed at coordinates
- [x] Client-side vector tiling for large local vector layers
- [x] Warning before loading very large vector files
- [x] Transparent rewrite of public S3, GCS, and Azure cloud-storage URLs in SQL queries
- [x] Shapefile and GeoPackage export
- [x] Apache Sedona as an additional SQL Workspace engine
- [x] Batch geocoding and reverse geocoding tools, with a multi-provider geocoding abstraction
- [x] Real-time multi-user collaboration (MVP) backed by a Cloudflare Worker
- [x] Scroll-driven story map builder, presenter, and standalone HTML export
- [x] User-editable legend for the print layout
- [x] Field statistics summary panel in the attribute table
- [x] AI Segmentation toolbox via [segment-geospatial](https://github.com/opengeos/segment-geospatial) (SamGeo) and Meta's SAM 3, proxied through the sidecar to a separate `samgeo-api` model server
- [x] Natural-language GIS assistant (Strands agent) that turns plain-English requests into auditable, undoable GeoLibre operations
- [x] Python automation API and an in-app Python Console
- [x] Python package: local raster, marker/cluster, and choropleth APIs; `split_map`, `add_legend`, and `add_colorbar` helpers; typed read-back of selected/drawn features; and `to_html` export
- [x] Homebrew Cask packaging for macOS
- [x] Native Android app from the same codebase via Tauri v2 mobile, with a CI workflow that builds signed, per-ABI release APKs (~40 MB) — see [Android](android.md)
- [x] `isMobile()` feature-gating that hides desktop-process tools (Whitebox, Raster, Conversion, AI Segmentation, PostgreSQL/Martin) on Android so nothing is shown that cannot run
- [x] Responsive, touch-friendly mobile layout: Layers/Style panels overlay the map as slide-over sheets on phones, pointer-event (touch) panel resizing, and safe-area insets so the toolbar clears the system status bar
- [x] Download Offline Area tool that pre-caches the current map view's basemap tiles into the service-worker cache
- [x] Service-worker caching of the CDN-loaded Pyodide and PGlite/PostGIS engines so browser SQL and Python keep working offline after first use

## v1.4: Jupyter beside the map, spectral indices, georeferencing, and field collection

- [x] Resizable, collapsible Notebook panel docked beside the map: the web build embeds a self-hosted JupyterLite site (in-browser Pyodide kernel) and the desktop build launches a uv-managed JupyterLab server, both seeded with a runnable Welcome tour. Notebook cells drive the live map through the shared scripting bridge via an auto-loaded `geolibre` client, and the JupyterLite theme follows the app theme — see [Notebook Panel](notebook.md)
- [x] Spectral Index toolbox under Processing → Raster (NDVI, GNDVI, NDWI, NDMI, NDBI, NBR, EVI, and SAVI) with Sentinel-2, Landsat 8-9, NAIP, and custom band layouts and a reflectance-scale knob, evaluated client-side via geotiff.js or on the rasterio sidecar through the existing raster calculator
- [x] Raster Georeferencer (Processing → Georeferencing): pin a non-georeferenced image to the map with ground control points, using a least-squares affine fit and per-GCP and RMS residuals, added as a corner-pinned overlay that persists in the project and works offline
- [x] Field Collection tool (Controls menu) for capturing point, line, and polygon observations with a per-layer custom form (text/number/date/choice fields and an optional inline photo), placed by device GPS or by tapping the map, with a floating quick-open control; captures are written to a tagged GeoJSON layer that flows into the attribute table, export, and offline use
- [x] Runtime overrides for `VITE_PYODIDE_INDEX_URL` and `VITE_DUCKDB_SPATIAL_EXTENSION_PATH` through the existing runtime-environment system, so air-gapped or corporate deployments can point Pyodide and the DuckDB Spatial extension at internal mirrors without rebuilding the app

## v1.5: Dashboards, in-browser Whitebox, map navigation history, and signed macOS installers

- [x] Dashboard panel of chart widgets that summarizes the loaded layers at a glance, with configurable charts and a collapsible layout that docks alongside the map
- [x] Whitebox toolbox now runs entirely in the browser through a WebAssembly runtime with raster I/O, so its tools (and GeoLibre's own WASM raster tools, now surfaced in the same toolbox) work with no Python sidecar
- [x] Print layout composer gained an explicit map-scale input, a title block with editable title and footer, page-size controls, and a custom print extent, with more reliable preview rendering for production-quality PNG and PDF map exports
- [x] Time Slider can bind existing vector layers already on the map to the timeline, animating their time-series attributes without re-importing the data
- [x] New View menu with viewport history navigation (step back and forward through previous map extents), a reset pitch and bearing control with a rotation indicator, a distinct north arrow in place of the ambiguous compass, a lock indicator when map bounds are restricted, and a refined default set of top-right map controls
- [x] Saved service library for web-service layers, so frequently used WMS, WFS, XYZ, and ArcGIS endpoints can be stored once and re-added with a click rather than re-entered each session
- [x] Add Data dialog is now fully internationalized and accepts comma decimal separators and drag-and-dropped CSV files for coordinate data
- [x] Inspect COG pixel values directly from the Identify icon, plus reversed and custom raster color ramps, the full colormap list, and a styling panel you can reopen from the layer actions menu
- [x] Customizable UI profiles that tailor which menus, panels, and data sources are visible, so a deployment can present a focused subset of the app to its users (see [UI Profiles](ui-profiles.md))
- [x] Bookmarks now capture the active layers alongside the camera, with selectable export, a resizable and reorderable panel, and a save-as name prompt
- [x] Sequential route (directions) network tool under Processing for computing routes through an ordered set of waypoints
- [x] Protomaps basemaps in the New project dialog, support for stacking multiple raster basemaps, and basemap element visibility presets in the layer control
- [x] Spinning Globe panel under Atmospheric Effects and customizable atmosphere halo and deep-space colors for the globe view
- [x] Notebook panel can split the workspace 50/50 with the map and auto-collapse the Style panel for more room, and the attribute table gains a column explorer for finding and toggling fields in wide tables
- [x] USGS LiDAR plugin replaces the previous LiDAR Viewer for browsing and loading USGS 3DEP point-cloud data, imported KML and KMZ layers honor their embedded symbology, and vector strokes can be sized in scale-proportional meters
- [x] macOS desktop installers are now signed with an Apple Developer ID certificate and notarized by Apple, so they open without a Gatekeeper workaround, with a generator for submitting GeoLibre to the official Homebrew cask (see [Downloads](downloads.md))

## v1.6: Multi-map layouts, advanced symbology and labeling, and plugin zip install

- [x] Multi-map grid that splits the workspace into a grid of map views with synchronized camera movement, so you can compare basemaps, layers, or time steps side by side
- [x] Advanced vector symbology with a rule-based renderer (filter-driven style rules), proportional symbols, fill patterns, and a built-in marker library for richer point and polygon styling
- [x] Label engine that labels vector features by any attribute, with placement and styling controls
- [x] Install external plugins from an uploaded zip on both desktop and web, alongside the existing manifest-URL and bundled drop-in paths, with the Manage Plugins list now sorted alphabetically
- [x] New vector analysis tools under Processing → Vector for movement, space-time, and cell-coverage analysis
- [x] Sample-data dropdowns standardized across every Add Data dialog, so each upstream-backed panel offers ready-to-load example datasets
- [x] Search places box in the Layers panel footer for geocoding to a location without leaving the panel
- [x] Accent color schemes beyond light and dark, so the UI theme can be tinted to a chosen accent color
- [x] Swap the core basemap by double-clicking it in the layer panel
- [x] Story map presenter gained a Reset button and auto-collapses the side panels while presenting for a cleaner full-screen story
- [x] Progressive Share setup that separates the website and local token steps for a clearer first-time configuration
- [x] Interactive sidecar help banners for the Whitebox toolbox and AI Segmentation that guide you when the Python sidecar is not running or fails to start
- [x] Guided update workflow with a startup update check, update preferences, and clearer status colors
- [x] Time Slider defaults an unspecified end date to the current date
- [x] Windows Package Manager (winget) packaging as `OpenGeos.GeoLibre`, so the app can be installed and updated through winget
- [x] A [Microsoft Store](https://apps.microsoft.com/detail/9nwt67rv531x) listing, so Windows users can install the signed, auto-updating build directly from the Store (see [Downloads](downloads.md))

## v1.7: Plugin UI host API, color ramp previews, and category-browsed Whitebox tools

- [x] Plugin UI host API that lets plugins register first-class right-sidebar panels, toolbar menus, and floating panels that dock beside the built-in Style panel instead of emulating an overlay, with external plugin toolbar menus now placed after the Help menu (see [Plugin API](plugin-api.md))
- [x] Color ramp gradient swatches in both the vector Style panel and the raster Color ramp picker, so you can see each colormap's gradient inline (on the trigger and beside every option) while choosing rather than picking from a plain list of names
- [x] Richer vector labeling with ArcGIS-style controls (anchor, X/Y offset, rotation, wrap width, and letter case), a Duplicate labels option, and unique/concatenate modes that collapse points stacked at the same coordinate into a single deduplicated label
- [x] Whitebox toolbox is now browsable by category directly in the Processing menu, with nested subcategory submenus, GeoLibre's own WASM tools grouped under their own subheading, an offline-bundled tool catalog for restricted environments, and tools that open the dialog preselected and scrolled into view
- [x] On-canvas collaboration session-status badge and roster (a pulsing live dot, connected-participant count, and an expandable client list that announces joins and leaves), plus a clear "Go to map and collaborate" button so the host has a non-destructive way back to the map
- [x] Welcome wizard is suppressed for embeds: project deep links (`?url=`) skip onboarding automatically, and a new `?welcome=0` parameter lets any embed opt out

## v1.8: Camera tours, live story maps, standalone HTML export, and map annotations

- [x] Record an animated camera tour to video straight from the Controls menu, with a clearer keyframe layout, per-keyframe recapture, a two-step save, and the ability to save and reload the entire tour setup as a JSON file
- [x] Story Map plugin can now compose its chapters directly on the live map instead of a separate editor, and generates a printable PDF handout of the finished story
- [x] Export a project to a single standalone interactive HTML file that runs offline with no server, plus a project gallery for browsing and opening shared projects with one click
- [x] Map annotation layer for drawing text, arrows, and highlights directly on the map, persisted with the project
- [x] Gridlines overlay (renamed from Graticule) draws a coordinate grid with edge labels across the map
- [x] Import geotagged photos as a point layer from their EXIF GPS, with manual placement and drag-to-position for photos that have no embedded coordinates
- [x] GeoRSS feed support in Add Data, loaded from a URL or a local file
- [x] EOX Sentinel-2 cloudless satellite imagery and Openbasiskaart added to the basemap library (Openbasiskaart via basemap-control 0.7.0)
- [x] Right-click context menu on the map for reading coordinates and reaching quick actions without leaving the canvas
- [x] Per-participant permissions and an in-app chat panel for real-time collaboration sessions
- [x] Organize bookmarks into folders for tidier, grouped saved views
- [x] Dedicated AI Providers section in Settings with per-feature provider dropdowns for choosing and configuring AI backends
- [x] Plugin API can now register native raster and tile layers, and offers a shared-rail (replace-style) right-panel dock mode for plugin panels (see [Plugin API](plugin-api.md))
- [x] Time Slider draws a pixel time-series chart for raster stacks, plotting a sampled pixel's value across the timeline
- [x] Colorbar panel gains a stacking direction control, a resizable panel, and a stack-order fix for multiple colorbars
- [x] Persistent mode banner for the Directions and Reverse Geocode tools so the active interaction mode stays visible
- [x] Copy to Clipboard added to the Print Layout composer for pasting the rendered map straight into other apps
- [x] Clearer Set view coordinate input workflow with support for degrees-decimal-minutes (DDM) entry
- [x] Raster paint controls gain a greyscale toggle, a reset action, and numeric inputs, plus info icons explaining layer zoom-visibility controls
- [x] Inline numeric opacity input in the layer control, with a fixed-name notice on the Background layer
- [x] Windows portable zip build, so the desktop app can run without installation

## v1.9: CAD import, smarter service discovery, and a docked SQL workspace

- [x] Add CAD drawings (DXF/DWG) as a layer, with a layer picker for choosing which drawing layers to load and a CRS selector for placing the geometry correctly on the map
- [x] WMS and WFS panels now read the service's GetCapabilities document to list the available layers and feature types, so you pick from a populated dropdown instead of typing layer names by hand
- [x] Generic Vector to Vector conversion tool that converts between any supported vector formats by file extension, alongside the existing targeted converters
- [x] SQL Workspace docks as a resizable panel beside the map (rather than a floating window) and gains editor autocomplete for tables, columns, and SQL keywords
- [x] Camera tours gain per-keyframe hold and transition duration controls for finer pacing, plus the ability to save and reload a named tour setup
- [x] Story Map plugin adds a hide-itinerary toggle, subtitle and byline fields on the printable handout, and dedicated start and closing slides for a more polished presentation
- [x] Transparent fill and outline option in the color picker, so features can be styled with no fill or no stroke without leaving the picker
- [x] Plugins can now use the maplibre-gl-raster stack and the projection control, expanding what external plugins can render and configure (see [Plugin API](plugin-api.md))
- [x] Legend populates automatically from a paletted raster's embedded color table, matching the map colors without manual entry
- [x] Website and GitHub links added to the Help menu for quick access to the project home and source

## v1.10: I3S scene layers, OGC API vector tiles, and local NetCDF/HDF loading

- [x] Add ArcGIS I3S scene layers (Integrated Mesh and 3D Object layers) as a data source, streamed and rendered in 3D on the shared deck.gl instance through a Tile3DLayer with the I3SLoader
- [x] Add Data now supports OGC API - Tiles vector tile services as a remote source, so standards-based vector tile endpoints can be added alongside XYZ and ArcGIS vector tiles
- [x] Load local HDF5 and NetCDF-4 files directly from disk, extending the NetCDF/HDF workflow beyond Cloud-Optimized references to files already on your machine
- [x] GeoEditor plugin can pull the vector features currently visible in the map view into the editor, so you can start editing what you are looking at without re-importing the source data

## v2.0: A 3D globe, planetary mapping, symbology interchange, and editable source layers

- [x] Switch any map pane to a **CesiumJS 3D globe** view that stays camera-synced with the 2D maps and mirrors the layer stack, adding a true photorealistic globe alongside the flat workspace (a Cesium Ion token is optional, and adds terrain plus Ion World Imagery as the fallback for a basemap with no raster form)
- [x] Planetary mapping with the OpenPlanetaryMap basemap set (Mars and the Moon) plus USGS Astrogeology basemaps for Mercury, Venus, the Galilean moons, Titan, Pluto, and Charon reprojected to Web Mercator, a per-project ellipsoid whose radius drives distance/area/scale, and a planet switcher in the Layers panel, plus an expanded EOX Maps catalog and dark-mode-aware basemap theming
- [x] Import and export vector layer symbology as OGC SLD, QGIS QML, and Mapbox GL style JSON, so styles round-trip between GeoLibre, QGIS, and the Mapbox/MapLibre ecosystem
- [x] Edit vector layers and write the changes back to their source, covering GeoPackage and GeoJSON files as well as PostGIS database tables
- [x] New Weather menu with live cloud and precipitation radar overlays (RainViewer), a Clouds overlay in the Controls menu, and a Google Earth-style sun position simulation for realistic lighting
- [x] Richer KML/KMZ support: render GroundOverlay images as map overlays (animated through the Time Slider when time-tagged) and display embedded Collada (.dae) 3D models
- [x] Render vector layers that carry Z coordinates in true 3D rather than flattening them onto the ground plane
- [x] Extract COG, WMS, and XYZ bounding-box subsets directly in the browser, and build a normalized-difference index from any HTTP COG
- [x] New built-in plugins: a Mapillary coverage and street-level image viewer, a Historical Imagery panel, and an Elevation Profile tool, plus a UTM easting/northing grid mode for the Gridlines overlay
- [x] Field Calculator can compute geometry length and area, and the attribute table supports Ctrl- and Shift-click multi-row selection
- [x] Google Earth-style camera-reset keyboard shortcuts, View in Google Maps and View in Google Earth actions, and a double-click terrain control for setting vertical exaggeration
- [x] Import delimited text (CSV) without coordinates as a standalone attribute table
- [x] All 13 locale catalogs completed, with the remaining hardcoded panel and dialog strings migrated to the translation system
- [x] The AI assistant can read provider API keys from OS environment variables, and the desktop diagnostics network log now captures native Tauri HTTP requests and classifies failed `fetch()` errors

## v2.1: A data-source Browser panel, route animation, in-browser object detection, and map recording

- [x] A QGIS-style **Browser panel** (Data Source Manager) for exploring and adding data from one place: browse map Services and Recent items, connect to PostGIS databases and browse their schemas and tables, drill into local files, save and reopen Favorites, add a New connection per service kind, and navigate the whole tree from the keyboard
- [x] **Route animation**: animate a marker along any line layer, follow the track in 3D with camera controls, and export the whole animation as an MP4 video
- [x] **In-browser object detection** that runs ONNX/YOLO models directly in the webview, no server or Python required
- [x] Record the map canvas (or a drawn bounding box) to a video file straight from the browser
- [x] A true native-resolution viewer for geotagged photos, so full-detail imagery stays crisp on the map
- [x] Wikipedia knowledge cards: click a place on the map to pull up its Wikipedia summary and info card
- [x] USGS planetary basemaps for nine more celestial bodies, extending the planetary mapping catalog
- [x] New OpenAerialMap plugin for searching open aerial imagery, plus a GEBCO ocean-bathymetry WMS sample with proper attribution
- [x] New Source Cooperative plugin for browsing [source.coop](https://source.coop) open data: search the catalog, walk a product's files, and add GeoParquet, PMTiles, COG, GeoJSON, and FlatGeobuf straight to the map (streamed from the source) or download them
- [x] The Whitebox toolbox is now a floating panel, and Processing subset tools can populate their bounding box from the current map view
- [x] Scale bar switches between metric, imperial, and nautical units
- [x] Bundled plugin drop-ins can set `activeByDefault` in their manifest, deployments can opt out of the welcome dialog, and the app now defaults to the Advanced interface and skips the welcome dialog on first run
- [x] Optional HTTP Basic Auth for the web (Docker) container

## v2.2: A styling overhaul, expression-driven fields and labels, print atlas, and browser-native conversions

- [x] A **rule-based renderer** with per-rule symbol properties, scale-dependent visibility, nested rules, and per-rule toggles, so a single layer can carry a full hierarchy of styling rules and hide anything that matches no rule when the else rule is off
- [x] A **Style Manager** that saves reusable symbol, color-ramp, and label presets to a personal library and applies them across projects
- [x] A symbology pack covering inverted-polygon masks, arrow and marker lines, and geometry generators (with attribute-driven centroid size and buffer distance), plus data-driven proportional sizing for marker icons
- [x] **Diagram symbology**: draw pie, donut, and bar charts on features straight from their attributes
- [x] A **data-defined labeling engine** with expression-driven label properties, placement priority, and full control over how labels are drawn
- [x] A shared **Expression Builder** — a function reference, searchable field list, live preview, and reusable variables — wired into filters, labels, styling, and selection
- [x] **Virtual fields**: expression-backed computed columns that update as the underlying data changes, plus a Raster Attribute Table for single-band categorical rasters
- [x] An **attribute form designer** with edit widgets, validation constraints, and conditional field visibility for structured data entry
- [x] **Persistent attribute joins** configured in layer properties, so a table can enrich a layer's features and stick across sessions
- [x] **Select by Expression** and **Select by Location**, plus live query layers backed by DuckDB SQL that re-run as the data updates
- [x] **Atlas / map series** in the Print Layout — generate one page per feature, or a uniform series of pages along a line such as a river or trail — and drop attribute-table and chart blocks onto the page
- [x] Browser-native format conversion for COG, FlatGeobuf, Shapefile, and GeoPackage, and Vector to PMTiles running on a background worker, no Python sidecar required
- [x] **Live GPS tracking**: a moving position marker, a recorded track log, and digitizing new features straight from the GPS feed
- [x] Data quality tools to check validity, fix geometries, and check topology rules, catching and repairing bad geometries before they cause trouble
- [x] A **Processing History** panel that lists every tool run, re-runs it with one click, and copies the equivalent Python code
- [x] Timelapse mode now animates EOX Sentinel-2 cloudless annual basemaps and NASA GIBS providers (Landsat/WELD and MODIS land cover) with a provider picker and legend
- [x] Desktop gains OS trust store and mTLS client-certificate support for native HTTP, automatic reload when local files change on disk, and Esri File Geodatabase (`.gdb`) layer support
- [x] New Natural Earth and Source Cooperative data browsers under Plugins > Web Services, including opening or streaming large GeoParquet from Source Cooperative
- [x] Terrain-aware 3D measurements in the Measure tool, optional title/source captions and on-map panel capture (HTML, legend, colorbar) in video recordings, and a new Georgian locale alongside full Arabic right-to-left support

## v2.3: An on-map Legend panel, iOS and Google Play, the GeoLens catalog, and space-time hot spots

- [x] An auto-generated **Legend panel** on the map that derives itself from the visible layers' symbology — per-class rows for graduated, categorized, rule-based, and expression styling, gradient bars for heatmaps and continuous raster colormaps, proportional-symbol size ramps, diagram fields, and land-cover labels read from a Raster Attribute Table — with an edit mode for renaming, hiding, and reordering entries, adding a section from a color dictionary, choosing a corner, collapsing sections, resizing the panel, and exporting the rendered legend as JSON, all saved with the project and shared with the Print Layout legend
- [x] **Symbology swatches in the Layers panel**: every row carries a dot, line, square, or image glyph colored from the layer's own styling, dimmed when the layer is hidden, so a tall layer stack reads at a glance
- [x] A new **GeoLens catalog browser** plugin for connecting to a self-hosted [GeoLens](https://github.com/geolens-io/geolens) server, searching its catalog, and adding datasets as signed vector tiles, OGC API Features GeoJSON, or server-rendered raster tiles, with automatic tile-token refresh and a Metadata link back to each dataset's page
- [x] **iOS support**, scaffolded end to end — Tauri iOS configuration, location permissions, a signing and TestFlight CI workflow, and a publishing guide. See [iOS](ios.md)
- [x] The **Android build is Google Play-ready**: a permanent `org.geolibre.app` package id, API level 36, 16 KB page-size alignment verified in CI, and a signed universal App Bundle published alongside the per-architecture sideload APKs. See [Android](android.md)
- [x] **Emerging Hot Spot Analysis**: aggregate timestamped points into a space-time cube, run Getis-Ord Gi\* per time slice, and classify every cell as a new, intensifying, persistent, diminishing, sporadic, oscillating, or historical hot or cold spot, entirely in the browser
- [x] The Time Slider animates **mosaic sources** — a MosaicJSON or STAC collection of many COGs per date — rendered as a full spatial mosaic through either the GPU or the WASM engine, with the WASM engine working in globe as well as mercator projection
- [x] **Copy and paste layer styles** between layers from the layer menu, so a set of vectors or rasters can be given one consistent look without restyling each in turn
- [x] **Multiple named AI profiles**: define several provider, model, and credential combinations, mark one as the default, and switch between them from the assistant panel
- [x] **Deep-link any Whitebox tool** with a `?tool=` URL parameter that opens the Processing dialog preselected and pre-fills the tool's form from the remaining query parameters, plus a Copy link button that builds a shareable link from the settings you changed
- [x] Add Data gains a source **CRS field for delimited text**, so CSVs with projected easting and northing columns land in the right place, and a **layer picker for multi-layer GeoPackages**, so a container full of feature tables adds only what you asked for
- [x] The layer metadata dialog reports a raster's real georeferencing read from the GeoTIFF header — CRS and EPSG code, pixel size and extent in CRS units, data type, nodata, compression, tiling, and overviews — in a resizable dialog
- [x] Type a coordinate into the place-search box to fly straight to it, in decimal degrees, DMS, or DDM, with no geocoder round-trip
- [x] A new Random extract vector tool, the active layer now persists with the project, turning on the Terrain control enables 3D relief immediately, and a Logos submenu adds Maptoolkit branding alongside the MapLibre logo

## v2.4: STAC and Earthdata catalogs, a free-flight camera, a timeline for tiles and data cubes, and a live embed API

- [x] A new **STAC catalogs browser** plugin that discovers public SpatioTemporal Asset Catalogs from STAC Index, connects to both static catalogs and STAC APIs, searches a collection's items, and adds any visualizable asset — COGs, GeoJSON, and the rest — straight to the map, so working with STAC no longer means leaving the app to hand-copy asset URLs
- [x] A new **Earthdata GIS browser** under Plugins > Web Services that searches NASA's EOSDIS ArcGIS portal and renders its imagery, map, and feature services, and its published web maps, as first-class layers, with the mosaic pixel-size limits that used to return blank tiles handled for you
- [x] A new **Hugging Face** panel that browses the Hub: search datasets or name an account, walk a repo's folders, and add its vector and raster files to the map through the readers that already handle each format — and go the other way, creating a dataset repo and uploading layers to it from inside GeoLibre
- [x] A **flight simulator**: a continuous, interactive free-flight camera you steer over terrain and 3D layers with the keyboard, instead of declaring a destination and watching a scripted `flyTo`
- [x] The **Time Slider now animates tiled data**: vector tiles, PMTiles, and MBTiles can be bound to the timeline and animated over their full extent, with the timestamp field detected from a live tile sample rather than requiring a local copy of the data
- [x] The Time Slider also drives a layer's **own internal time dimension** through a generic temporal adapter, so a data cube such as a Zarr store joins the shared timeline instead of carrying its own bespoke time control, and the binding is saved with the project
- [x] **Zarr gets a real Add Data path**: an Add Zarr Layer dialog for remote stores or a folder on disk, variable and dimension pickers that offer the store's actual coordinate values rather than raw indices, and a Selector field that now applies to a layer already on the map
- [x] **OGC API - Features** collections can be added as vector layers, the JSON-native successor to WFS, from whatever URL you have in hand — a landing page, `/collections`, or a full items URL
- [x] A versioned **`postMessage` API for host pages** that frame GeoLibre: load a project, move the camera, highlight features, and open a processing tool at runtime, with `ready`, `projectLoaded`, `selectionChanged`, `viewChanged`, `toolCompleted`, and `serverFileWritten` events coming back out. Off unless the deployment names its trusted origins. See [Embedding & Sharing](user-guide/embedding.md#talking-to-the-map-at-runtime)
- [x] **Jupyter clients outside the app can drive the map**: attaching VS Code's Jupyter extension, `jupyter console`, or nbclient to the desktop app's Jupyter server now makes `fly_to`, `add_geojson`, and the rest work, because the transport follows the kernel's server rather than how the notebook happens to be displayed
- [x] A new **H3 hexagonal grid plugin** that renders the H3 grid over the current view at a chosen resolution, identifies a cell to inspect its index, parent, children, neighbors, and center, and exports the grid or the selection as GeoJSON or CSV — plus typing an **H3 cell index** into the place-search box, as a hexadecimal string or a 64-bit integer, to frame and outline that cell
- [x] **Object detection on geotagged photos**: run the in-browser ONNX/YOLO models over an imported photo layer, not just map imagery
- [x] The AI assistant gains a **model picker in the panel itself**, refreshed model lists for every provider, credentials that survive a provider change, and arrow-key recall of previous prompts
- [x] **Indicator (KPI) tiles in the Dashboard panel**: a big-number widget with count, sum, mean, min, max, or median aggregation and custom prefix and suffix, alongside the existing chart widgets
- [x] **Editing GeoLens datasets in place**: a dataset added as GeoJSON can be redrawn with the GeoEditor or retyped in the attribute table, and the plugin's Edits section shows what changed and writes it back to the GeoLens dataset — added, moved, and deleted features become per-feature `POST`/`PATCH`/`DELETE` calls, with the row ids GeoLens assigns stamped back onto the layer. Private GeoLens rasters also render now, with the API key attached to exactly their tile URLs and nothing else
- [x] Plugins can call `addZarrLayer` to use the Zarr renderer GeoLibre already ships instead of bundling their own, keep their own paint properties on custom layers so the Style panel's sliders actually do something, and expose layer groups of their own
- [x] GeoLibre is on **[Google Play](https://play.google.com/store/apps/details?id=org.geolibre.app)**, so Android users can install the signed, auto-updating build in one tap instead of sideloading an APK (see [Downloads](downloads.md#android-installation))
- [x] GeoLibre Desktop is on the **[Mac App Store](https://apps.apple.com/app/geolibre-desktop/id6796848769)**, a sandboxed build of the same app that installs and updates through the Store. It trades the Python sidecar engines, server-backed PostgreSQL/PostGIS layers via martin, the local Jupyter server, Earth Engine sign-in, and external plugin installs for that convenience, so the Homebrew and DMG builds remain the full-feature route (see [Downloads](downloads.md#mac-app-store))
- [x] Linux **AppImage releases now carry update information and a `.zsync`**, so AppImageUpdate, AppImageLauncher, AppManager, and AM can update the app and transfer only the blocks that changed instead of the whole download
- [x] All 15 non-English locales are back at 100% coverage, Georgian included

## v2.5: QGIS and ArcGIS Pro project import, discrete global grids, hyperspectral cubes, and a self-hostable server

- [x] **QGIS project import**: open a `.qgs` or `.qgz` and get its layers, nested groups, group visibility, layer order, styling, and saved map view rebuilt in GeoLibre, with a per-layer report of anything that had to be skipped rather than an all-or-nothing failure. See [Projects](user-guide/projects.md#importing-a-qgis-project)
- [x] **ArcGIS Pro project import**: `.aprx` and `.mapx` files are read straight from their CIM JSON without ArcPy, restoring the chosen 2D map's extent, local vector and GeoTIFF layers, nested groups, visibility, single symbol, unique value and graduated colour symbology, field labels, vector-tile portal items, cached map services, and hosted FeatureServer sublayers. See [Projects](user-guide/projects.md#importing-an-arcgis-pro-project)
- [x] **Discrete global grid systems** arrive as three new plugins under Plugins > DGGS — **A5**, **DGGRID**, and **DGGAL** — that render the grid over the current view at a chosen or automatic resolution, identify a cell to read its id, parents, children, neighbors, and center, and add the grid or the selection to the map as a layer or export it
- [x] **DGGS processing tools** to match: a DGGS Generator that fills an extent with cells, DGGS Binning that aggregates a point layer into them, and DGGS Compact that collapses a full set of children into their parent
- [x] **Hyperspectral NetCDF and HDF grids become readable data rather than a single grey band**: local grids are colormapped in the browser from the same catalog the Style panel uses, the camera fits to the layer on add, and a cube gains an RGB band combination picked by wavelength
- [x] **A 3D image cube view** renders a hyperspectral scene as its six exterior faces with draggable slice cuts, so a volume can be read as a volume — windowed and strided reads keep a full EMIT reflectance variable within what the browser can hold
- [x] **Spectral profiles from a click**: identify a pixel on a NetCDF layer to read its value, walk the band axis to chart its spectrum against wavelength, and compare up to six sampled points, each marked on the map as a numbered dot in its chart color, in a floating draggable window that exports as PNG or CSV
- [x] **Sharing, accounts, and live collaboration can now be self-hosted**: the projects and identity contract is written down, with a FastAPI reference implementation and a plain Node collaboration relay sharing one session core, and a single conformance suite runs against both relays so their permission behavior cannot drift. See [Server API](server-api.md)
- [x] A published web image can be **pointed at that server at runtime** through `GEOLIBRE_SHARE_URL` and `GEOLIBRE_COLLAB_URL`, instead of forking the image to rebuild it, with `off` removing Share and the Project Gallery entirely and a malformed value refusing to boot rather than quietly uploading projects to the public hosted service
- [x] **Smart styling on add**: each new vector layer takes the next unused color from a qualitative palette with sizing that follows its dominant geometry, so a freshly loaded stack is legible before the Style panel is ever opened, and a dismissible **Style suggestions** strip offers up to three one-click renderers derived from the layer's own attributes
- [x] **Vector-tile layers can be classified by their tile attributes**: PMTiles, MBTiles, and remote vector tiles carry no local features, so the Style panel now samples what the viewport has already loaded to fill in the field list and the classifier's values, and 3D extrusion defaults to a real height property
- [x] **Quick analysis** from the map's right-click menu and a layer's actions menu: buffer the clicked point at three distances or drive and walk isochrones from it, and buffer, centroid, convex hull, or bounding-box a whole layer, with defaults filled in and every run landing in Processing History, re-runnable and copyable as Python
- [x] An **Elements panel** that lists the map's annotations — text, arrows, rectangle, ellipse and freehand highlights, pin markers, sticky notes, and placed images — so each one is managed from a list instead of hunted for on the canvas, with a placed image optionally pinned to an extent so it scales with the view. See [Annotations and the Elements panel](user-guide/map-controls.md#annotations-and-the-elements-panel)
- [x] A **Layer Library**: save a fully configured layer, with its source, style, labels, filters, joins, virtual fields, and attribute form, then re-add it to any later project in one click from the Browser panel's My Data section, and export the library as a JSON bundle to share with a team
- [x] **Project duplication, templates, and open-a-copy**: duplicate a project, save one as a reusable template that keeps the basemap, groups, styles, legend, widgets, and layout while stripping the data, and open a copy of anything in the gallery
- [x] **Live layer connections persist with the project**: the refresh cadence, last-synchronized time, last error, and on-failure policy for WFS, GeoJSON URL, and Add Vector Layer URL layers are saved as a `connection` record, so a reopened project keeps refreshing on schedule and the Layers panel shows each live layer's status
- [x] **Open-data catalog browsers** for **ArcGIS Hub**, **Socrata**, and **CKAN** (Humanitarian Data Exchange) under Plugins > Web Services: search public dataset catalogs by keyword, restrict an ArcGIS Hub search to the current map area, page through results, and add a dataset to the map or download it
- [x] **Geocode a CSV at import time**: the Delimited Text panel gains an Addresses mode that concatenates the columns you pick and geocodes each row through the project's provider, keeping unmatched rows as null-geometry features so they stay visible and fixable in the attribute table rather than being silently dropped
- [x] A **CartoCiudad (IGN España) geocoding provider** for forward and reverse geocoding against Spain's official address data, with no API key
- [x] **KML and KMZ layer export**, so a styled layer can go back out to Google Earth, and **KML Super-Overlay import**, which serves a `NetworkLink`-driven tile pyramid to the map instead of loading the whole thing at once
- [x] A **Dashboard selector widget** that turns a categorical field into a set of chips and cross-filters every other widget bound to the same layer, in single- or multi-select mode
- [x] **GPS Tracking reads an external NMEA receiver** over Web Serial or Web Bluetooth, with a baud-rate picker and a live sentence and fix counter, alongside the device's own geolocation. See [GPS tracking](user-guide/map-controls.md#gps-tracking)
- [x] The Processing dialog stops asking users to translate on their behalf: distance parameters on WGS84 vector layers get a **metric unit picker** that converts to the degrees the tool actually reads, EPSG parameters get a **searchable CRS catalog** grouped into Geographic and Projected, and Download OSM Vector's four boundary numbers become one **Area of interest** control with Use map extent and Draw on map
- [x] **GeoLibre Desktop is on the [Mac App Store](https://apps.apple.com/app/geolibre-desktop/id6796848769)**, a sandboxed build of the same app that installs and updates through the Store. See [Downloads](downloads.md#mac-app-store)
- [x] **GeoLibre is on the [App Store](https://apps.apple.com/app/geolibre/id6796039674)** as a native iPhone and iPad app, built from the same codebase via Tauri v2 mobile and approved by App Store review, so iOS users install and update it in one tap. See [iOS](ios.md)
- [x] The `geolibre` Python package gains **leafmap-parity helpers**: local raster, marker and cluster, and choropleth layers, `split_map`, `add_legend`, and `add_colorbar`, typed read-back of selected and drawn features, and `to_html` export. See [Python package](python.md)
- [x] **Thai** joins the shipped locales, bringing the catalogs to 16 languages besides English
- [x] Vector export honors the fields you hid in the attribute table, plugins can read a pixel off a native Zarr layer with `queryZarrLayer`, layers move into a group as a whole selection, and the print extent can be drawn by touch

## v2.6: Data and style deep links, an MCP server for AI clients, COG-backed terrain, and a design system of its own

- [x] **Deep links can carry the data itself**: `?data=` opens a hosted GeoJSON, GeoParquet, COG, PMTiles, a REST endpoint returning a FeatureCollection, or a ZIP of GeoJSON files without publishing a project file first, `?style=` applies vector or raster symbology beside it, and a compact GeoLibre style export makes that style file easy to produce from a layer already on the map. See [Embedding & Sharing](user-guide/embedding.md)
- [x] **ArcGIS MapServer and ImageServer join Add Data**: the two service types that serve rendered images load as ordinary raster layers, so opacity, the Style panel's brightness, contrast and saturation controls, reordering, and project save and reload all work on them, drawing tiles from the service's own fused cache where it was built on the standard Web Mercator scheme and from `/export` or `/exportImage` otherwise. Sublayers are browsed and picked from the service's own list rather than typed in as ids, and an ImageServer rendering rule is one field away
- [x] **A Cloud Optimized GeoTIFF can drive 3D terrain**: terrain was locked to the global AWS Terrarium tiles, so higher-resolution local elevation could not shape the hillshade. Terrain settings now accept a single-band EPSG:3857 or EPSG:4326 COG over HTTP or from a local file, read in ranges and encoded to Terrarium tiles through a custom MapLibre protocol
- [x] **Regional basemaps, starting with China**: GeoLibre's defaults are hosted outside mainland China with no presence inside it, so from there the picker offered nothing that loads. A collapsed **Regional** section in both the New Project and Change Basemap panels adds five keyless Chinese basemaps (高德地图, 高德卫星, 高德混合, 腾讯地图, 腾讯深色), with the same providers plus Tianditu in the Basemaps control plugin, and the section is driven by a table in core so a second region is an entry rather than another dialog change
- [x] **The basemap you picked is the one you come back to**: an empty startup workspace seeds from your last selected basemap, while a project's own basemap stays authoritative and planetary bodies keep their ellipsoid behavior
- [x] **Collaboration snapshots are portable**: a guest could join a session and see an empty map, because snapshots kept local file references and control-managed vector data the collaborator cannot read. Shared layers now embed their features, a host seeds the first snapshot instead of waiting to make an edit, guests arrive at the host's viewport, and the session Copy button yields a joinable URL. See [Collaboration](collaboration.md)
- [x] **Map comments become navigable**: clicking a pin on the map reveals, highlights, and scrolls to its card, the panel ships collapsed on the Style rail so it is discoverable, `C` places a new comment from the command palette, and comments are saved with the project. See [Review comments](user-guide/map-controls.md#review-comments)
- [x] **An MCP server for authoring projects**, `geolibre-mcp`: a headless stdio server that lets an AI client write real `.geolibre.json` files with no browser and no running app, composing them from the same builders the Python package already uses, so anything it writes opens unchanged in the desktop app, the web app, and the Jupyter widget. Every read and write is confined to the roots given by `--root` or `GEOLIBRE_MCP_ROOTS`. See [MCP server](mcp.md)
- [x] **The Python package manages layers and moves the camera without a browser round trip**: reorder, duplicate, rename, and remove layers, read attribute values, and frame the map as plain project mutations on `Map` and `Layer`, with the authoring helpers exported for scripts that never display a widget, and credentials swept out of anything a notebook cell might print back. See [Python package](python.md)
- [x] **Whitebox tools run from the Jupyter widget**: `list_whitebox_tools` and `run_whitebox_tool` reach the bundled WASM catalog over the same channel the camera and the client-side algorithms already use, resolving `Layer` handles to layer ids and adding both vector and raster outputs back to the map, so terrain and raster work no longer means leaving the notebook for the UI
- [x] **Topological polygon digitizing**, so a polygon drawn against its neighbor shares that edge instead of leaving a sliver or an overlap behind
- [x] **Print Layout gains an intersecting page filter**, so an attribute-table block can list every feature the page touches rather than only the ones that fall wholly inside it, correct across the antimeridian and for a view panned several world copies from home
- [x] **Story map PDF handouts get clickable location markers**: each chapter page carries a pin drawn with its tip on the chapter camera's centre coordinate and a PDF link that opens that coordinate in Google Maps, taking the story's marker color, so a reader of the printed handout can navigate to the place
- [x] **A design system of the app's own, in place of stock shadcn**: self-hosted IBM Plex Sans and IBM Plex Mono so the interface reads the same everywhere instead of Segoe UI on Windows, Roboto on Linux, and SF on macOS; a real dark-mode elevation ladder where panels, dialogs, and menus had all shared one near-identical color; theme-aware shadows that were effectively invisible in dark mode; and a single map-glass treatment for chrome floating over the map, replacing eleven drifted copies of it
- [x] **Embeds can lead with the map**: a `panels=collapsed` layout keeps the Layers and Style icon rails reachable while starting both panels collapsed, and the top toolbar can be hidden outright for a focused viewer, giving a middle ground between panels open and panels gone. See [Embedding & Sharing](user-guide/embedding.md)
- [x] **An optional Clerk access gate** for hosted deployments that need individual sign-in, with an optional waitlist screen, loaded on demand and kept out of the default PWA precache. The gate is decided by the build target rather than by a client-controlled query parameter, and public, native, and embedded builds are unchanged. See [Getting started](getting-started.md)
- [x] **A no-external-CDN build** for deployments that cannot load from untrusted third-party hosts: `GEOLIBRE_NO_EXTERNAL_CDN=1` strips the GeoLibre-controlled CDN references, vendors the PGlite and CereusDB engines into the build rather than dropping them, and makes the few features that genuinely need a remote host say so up front instead of failing at the end of a run. See [Self-hosting](self-hosting.md)
- [x] **External plugins can query layers read-only**, reading the features a layer holds through the host rather than re-fetching and re-parsing the source themselves. See [Plugin API](plugin-api.md)
- [x] **Persian and Vietnamese join the shipped locales**, bringing the catalogs to 18 languages besides English, with Persian set in Vazirmatn and only that font's arabic subset shipped, so no other locale pays for it
- [x] Selecting a layer no longer pops the Style panel open over the map; it expands from an explicit **Open Style panel** item in the layer's menu instead

## v2.7: A visual Model Builder, STAC assets of every kind, a Chrome data opener, and selection by drawing

- [x] **Processing workflows are drawn on a canvas**, ArcGIS Model Builder style: drop tools as nodes, wire an output into the next tool's input, and save the graph as a model that re-runs as one job, with the whole graph validated (cycles, missing connections, invented parameters, a string where a number belongs) before anything executes
- [x] **The AI assistant can author a model from a plain-English description** and open it on the canvas for review before it runs, drawing on the same palette as the canvas itself, so a raster chain such as fill depressions to flow accumulation to extract streams is a valid model. It asks before replacing unsaved canvas work or a run still in flight. See [AI assistant](user-guide/ai-assistant.md)
- [x] **A model copies out as a runnable Python script**, so a workflow built by pointing and clicking continues in the Notebook panel or JupyterLite rather than stopping at the canvas
- [x] **The STAC browser adds every asset type the app can draw**: PMTiles archives, GeoParquet tables, and Zarr stores with a variable picker join the COGs it already loaded, an Icechunk repository is read through its own manifest and keyed by branch rather than by repository alone, and Azure-hosted assets are signed at add time so a private Planetary Computer container opens like a public one
- [x] **A static STAC catalog can be browsed as a tree**, not only searched: walk its collections and sub-collections, open a folder to read it, and start a search from whatever you picked, flying to that collection's own extent
- [x] **Select features by drawing on the map**: QGIS-style click, rectangle, polygon, freehand, and radius gestures, with Shift and Alt combining the result into the existing selection and Clear selection sitting alongside them, so picking a handful of features means pointing at them instead of describing them in an expression
- [x] **Open data in GeoLibre**, a [Chrome extension](https://chromewebstore.google.com/detail/open-data-in-geolibre/joinecgbfoldanidcoakpjgkbaceaooj) on the Chrome Web Store, collects the dataset links and map services on the page you are viewing (WMS, WMTS, WFS, OGC API - Features, ArcGIS Feature Services, XYZ/TMS, and vector tiles, including services detected inside embedded maps and raw responses) and opens the ones you pick together on one GeoLibre map
- [x] **Apache Iceberg tables load as vector layers**, read in-browser through DuckDB's `iceberg` and `spatial` extensions from a table's metadata location or an attached REST catalog, reporting the table's true row count from the manifest before anything is scanned, taking the geometry column's CRS from the schema, and letting an optional SQL box decide which rows are rendered
- [x] **Three vector tools the client-side suite was missing**: Merge layers, with a multi-layer parameter picker that unites attribute schemas and can record each feature's source layer; Extract vertices, which turns every vertex into a point carrying its part and vertex index; and Points along geometry, which walks lines and polygon boundaries geodesically at a fixed interval
- [x] **Encoded polylines become a first-class format**: a codec for Google and OSRM precision 5 and Valhalla and Mapbox precision 6, with an interactive preview and coordinate inspector in Add Data, batch parsing with custom delimiters, processing tools, layer export at either precision, and matching support in the Python package
- [x] **An activity log for shared projects and collaboration sessions**: a project owner can read who opened and edited a shared project, and a session host can download the session log, bounded in both entry count and stored bytes and read through a bearer token rather than a URL query. See [Server API](server-api.md)
- [x] **Automatic editor tracking on a vector layer**: created-by, created-at, edited-by, and edited-at fields fill themselves in as features are added and changed, configured per layer and saved with the project. See [Project format](project-format.md)
- [x] **Building massing authoring**: sketch a footprint, give it a height, and get an extruded mass, with the extrusion style managed for you as massing features come and go and ordinary polygon sketches left flat
- [x] **The Elevation Profile plugin profiles the line features you have selected**, so a route already on the map is charted without redrawing it by hand
- [x] **Plugins and processing tools are translatable**: plugin display names resolve through one place, so a plugin no longer reads translated in the Plugins menu and English in the command palette, and every registry tool name, description, group label, parameter, and select option is generated into the English catalog for translators to work from. See [Internationalization](i18n.md)
- [x] **A PostGIS table with more than one geometry column stops being a guess**: every registered geometry column is offered in Add Data, validated against the PostGIS catalogs, and carried through read, save, and refresh
- [x] **A shared link can carry presentation settings**: `settingsUrl=` loads language, layout, accent theme, and UI profile before the first render, restricted to presentation fields so a link cannot inject credentials, plugins, or local paths, and lasting for that page only instead of replacing what the user has saved. See [Embedding & Sharing](user-guide/embedding.md)
- [x] **Geometry generators become attribute-driven**: derived centroids scale with a field as proportional symbols, and each feature's buffer takes its distance from a column instead of one typed number, following QGIS's data-defined overrides
- [x] **Excel workbooks import as point layers** from their X and Y columns, with a worksheet picker
- [x] **The Layers panel search box searches the map's own data**: the typed query is matched against the attributes of the loaded vector layers alongside the geocoder, running locally so data matches appear before the network answers, grouped by layer above the place results and ranked exact match first, then prefix, then contains, with picking a feature selecting it on its layer and flying to it with the attribute table's highlight
- [x] **A composite score builder for suitability and index analysis**: normalize two or more numeric fields (min-max, z-score, rank, or quantile), weight them, combine them with a weighted arithmetic or geometric mean, and write one index (0-100 by default, 0-1 on request) that the layer is immediately styled by, with how a feature missing a value is treated made an explicit choice rather than a silent default
- [x] A Style panel button on every layer card, field statistics scoped to the selected features, USGS LiDAR clipped and downloaded as COPC, ArcGIS ImageServer raster functions browsed from the service's own list, and `?data=` accepting several URLs at once

## v2.8: A popup designer, quick filters, per-layer permissions, and the packages on npm

- [x] **An author decides what a viewer sees on click and hover**: a per-layer Popup section in the Style panel picks which fields the Identify popup shows, in what order, under what labels, with what number, date, link, and image formatting, what titles it, and whether a hover tooltip follows the pointer — so a shared map, a `layout=viewer` embed, or a story-map chapter stops showing join artifacts, editor-tracking columns, and internal ids to its readers. See [Project format](project-format.md)
- [x] **Quick filters answer a layer with controls instead of an expression**: pick a field and GeoLibre profiles its values to offer the matching control — checkboxes with per-value counts for a categorical field, a range slider with typed bounds for a numeric one, a date range for a timestamp, a text match otherwise — with the control state saved, not the compiled expression, so a filter can always be reopened and changed. A filtered layer is flagged with a funnel icon and cleared in one action, the controls render in the read-only viewer layout, and a host page's `setFilter`, the Time Slider's window, and a user's own filter now narrow a layer together rather than clobbering each other
- [x] **Per-layer capabilities**: a layer can be marked read-only or restricted to creating, updating, or deleting features, and both the UI and the backend enforce it, so a reference layer in a shared project cannot be edited by the people it was shared with
- [x] **Per-layer cartographic blend modes**: overlaying color or imagery on a hillshade takes Multiply rather than reduced opacity, which dilutes both layers instead of combining them. MapLibre exposes no per-layer blend API, so the render loop is wrapped to set the GPU blend state while one layer draws, blending in the right z-position of the same canvas, with fills and lines composited as one surface and labels left out so place names stay legible
- [x] **`@geolibre/core` and `@geolibre/map` publish to npm**, so another application can build on GeoLibre's store, project schema, and MapLibre layer-sync engine without vendoring the monorepo. See [Maintenance](maintenance.md)
- [x] **An agent skill for driving GeoLibre from outside the app**: `skills/geolibre/` is a SKILL.md plus progressive-disclosure references for the MCP tool surface, the Python API, hand-written project JSON, and the basemap/ramp/format catalog, so an external agent knows which entry point to reach for and in what order to call it. Its copy is guarded by a test against the real registries. See [Agent skill](agent-skill.md)
- [x] **Interactive SamGeo segmentation**, a dockable SAM3 workflow with text, point, box, and automatic modes, reprojecting results into WGS84 so the generated polygons land where the imagery is
- [x] **The Python package speaks Earth Engine and xarray**: `add_ee_layer` turns an authenticated Earth Engine image, collection, feature collection, or feature into a restorable tile layer geemap-style, and a `DataArray` or `Dataset` is materialized as a session-scoped COG that renders directly in the browser. See [Python API](python.md)
- [x] **Every shipped locale is complete again**, three times over: the Whitebox toolbox's 1066 tool names, 45 subcategory labels, and unlocked tool parameters are generated into the catalogs and translated into Simplified Chinese, the SamGeo panel, Whitebox job strings, and the language-pack manager are filled in across all 18 locales, and a later sweep closed the 136 keys that had drifted out of every non-English catalog. See [Internationalization](i18n.md)
- [x] **A tiled archive opens as a group of its source layers**, so a multi-layer PMTiles file lands as one folder of named, individually styleable layers instead of a single opaque row
- [x] **Basemaps are previewed, not just listed**: each raster entry shows a z=2 tile and each keyless style entry shows its background color and then an offscreen MapLibre snapshot, so a basemap can be told apart before it is applied
- [x] **A configurable startup map view** in Settings, so a deployment or a personal install opens where its users work rather than on the world
- [x] **GeoEditor sketches export as a project layer**, carrying their style, opacity, and visibility, so drawn work leaves the editor without being redrawn or re-imported
- [x] **KML folder structure survives import**: placemarks that sit inside a Folder become one layer per folder, the rest stay merged per file, and the import frames the combined extent
- [x] Release downloads are mirrored to GitHub Pages and `web.geolibre.app` moved there, the Model Builder panel maximizes across the map canvas, the annotation toolbar collapses, hosted-site analytics became opt-in at build time (and never ship in the desktop, Jupyter, Docker, or fork builds — see [Privacy](privacy.md)), and the docs gained a [Video Tutorials](tutorials/videos.md) page and a user guide checked against the running app

## v2.9: A tokenless 3D globe, kiosk and classroom deployments, docked service panels, and keyless global elevation

- [x] **The 3D globe no longer needs a Cesium Ion token**, and it finally draws the project's own basemap. The pane used to hide itself unless a token was configured and then ignored the basemap entirely, so a project saved with a globe reopened as a flat map and a dark-themed project kept a bright globe in the corner. Planetary and regional basemaps carry over as raster tile sets, GeoLibre's vector styles map to a keyless raster basemap of matching tone, and the blank basemap draws a bare ellipsoid. A token is now an upgrade rather than a gate: it adds Cesium World Terrain and Ion world imagery
- [x] **The two panes finally agree on scale**: the globe camera aims at the terrain surface rather than the ellipsoid, so a view over high ground stops rendering more than twice as close as its 2D twin. The globe also builds a bare `CesiumWidget` and imports `@cesium/engine` directly instead of the `cesium` barrel, dropping the ten widgets it only switched off again and the Knockout dependency that came with them, and it now has automated coverage for the first time
- [x] **Kiosk and classroom deployments can lock the app down**: a capability model in `@geolibre/core` defines what a build is allowed to do, and the UI, the command palette, the keyboard shortcut layer, and the embed API all enforce it, so a denied action cannot be reached from a menu, a shortcut, or a host page. Denials explain themselves inline rather than silently disabling a control, and per-layer permissions from v2.8 now sit under one model. Processing, sidecar tools, project editing, data loading, plugins, and settings each gate independently
- [x] **Elevation data without an account**: a keyless global DEM downloader mosaics and clips the public AWS Terrain Tiles to the current map view or a bounding box drawn on the map, straight from Processing > GeoLibre Toolbox > Raster, with no API key to obtain and in-flight downloads cancelled when the tool closes
- [x] **Web Services plugins dock like everything else.** The first five moved into the shared dockable panel host, keeping their MapLibre control lifecycle and layer sync, so a catalog browser resizes, collapses, and sits alongside the Layers and Style panels rather than floating over the map
- [x] **Two new open-data catalogs** under Plugins > Web Services: **Planet Open Data**, which opens Planet's disaster releases through the STAC browser with the public catalog preselected, and **Vantor Open Data**, a STAC explorer for pre-event and post-event imagery that filters by event and phase, draws a bounding box, and picks its own COG rendering engine (GPU, WebAssembly, or TiTiler). Catalog plugins that share panel state are now mutually exclusive, and a failed switch restores the plugin it displaced
- [x] **Identify answers for every visible layer at once**, folding vector features and raster pixel values from all visible queryable layers into one grouped, expandable popup, instead of making you pick a layer first and click again
- [x] **Annotation layers are fully editable**: an Elements panel lists what a layer holds, image overlay corners stay synchronized when an annotation moves, and the style controls shown are the ones that apply to the selected element
- [x] **GeoParquet's `geo` metadata is read in full** — `version`, `primary_column`, `encoding`, `geometry_types`, `bbox`, `covering`, and `edges` — alongside the CRS a Parquet 2.0 file records only on its geometry column's GEOMETRY/GEOGRAPHY logical type, which GeoLibre previously could not see at all. A 3D `bbox` is now read minima-first rather than mistaking its ymax for an elevation, and a lon/lat table without geometry is recognized
- [x] **GeoLibre embeds in a Plotly Dash app** through a new `DashMap` component, which pushes project changes into a mounted iframe after the ready handshake the way the Jupyter widget does. See [Python API](python.md)
- [x] **Projects open the way files do**: double-clicking a `.geolibre.json` in the desktop file manager opens it through a file association (with native project events on macOS), and dropping one on the map switches projects, keeping the unsaved-work prompt and reporting a bad file as a project error rather than a failed layer
- [x] **Background controls say what they do**, and a Blank background takes a custom color that survives a style reload and follows the theme by default, without bleeding into the planetary and regional styles that carry their own
- [x] Shift and Shift+Alt reach click selection again, so add and intersect work across multiple features instead of every click replacing the selection; remote zipped Shapefiles load in the web build; and all 18 shipped locales are complete again after the identify, Vantor, and Cesium features landed. See [Internationalization](i18n.md)

## v3.0: Cesium as a first-class rendering engine, dynamic 3D scenes on the globe, ArcGIS write-back, and editable SVG print layouts

- [x] **Cesium can be the primary rendering engine, not just a side pane**: View → Rendering engine switches the main map area between MapLibre 2D and Cesium 3D, saved with the project, so a 3D-first workflow no longer builds a split layout it does not want and keeps a MapLibre map it is not looking at. Behind the switch, the whole app now drives the map through a renderer-neutral `MapEngine` interface with `CesiumEngine` as its second implementation, and menus, tools, and plugins are gated on what the active engine can actually do rather than silently doing nothing. See [Architecture](architecture.md#3d-globe-view-cesiumjs)
- [x] **The globe carries its own chrome**: Reset view, fullscreen, and a scene-mode picker for 3D, 2D, and Columbus views (the flat modes in Web Mercator to match the project map), a native basemap and terrain gallery with Cesium Ion imagery plus keyless Esri and OpenStreetMap styles, cursor coordinates and elevation in the shared status bar, and controls that move between corners like their 2D counterparts
- [x] **Vector layers look and behave the same on the globe as on the map**: per-feature categorized, graduated, rule-based, expression, proportional, and marker symbology compiled from the same paint expressions the 2D map uses; field and expression labels; point clustering and batched rendering for large point layers; polygon extrusion and true Z elevation instead of clamping everything to the ground; layer filters, the Time Slider clock, and story-map opacity fades; and click popups, hover tooltips, identify, and highlighting through the same popup designer
- [x] **Almost every layer kind reaches the globe**: COG, raster PMTiles, local MBTiles, and native tile fetchers through one protocol bridge; vector tiles, vector PMTiles, and vector MBTiles draped through a hidden MapLibre renderer so their styles match exactly; ArcGIS MapServer, WMTS, and image overlays; and I3S scene layers, LiDAR point clouds, and Gaussian splat tilesets loaded natively by Cesium
- [x] **Cesium-native content beyond parity**: Cesium Ion tilesets and imagery by asset id (with quick picks for Cesium OSM Buildings, Google Photorealistic 3D Tiles, and Asset Depot samples), 3D Tiles classified from the Style panel through a translator to `Cesium3DTileStyle`, time-dynamic **CZML** scenes for orbits, trajectories, and moving entities synchronized with the globe clock, and native **KML/KMZ** that keeps document styling, overlays, and network links. See [Optional 3D globe credentials](getting-started.md#optional-3d-globe-credentials-cesium-ion)
- [x] **Tools and plugins follow you onto the globe**: drawing extents and dragging model pins, screenshots, print layouts, video and camera-tour recording that wait for terrain and tiles to settle, an Elevation Profile sampled from the active Cesium terrain, and native globe branches for the Sun simulation, Atmospheric Effects, Flight Simulator, Clouds, and Precipitation plugins. Plugins declare which engines they support, and switching renderers suspends the unsupported ones while keeping their settings. See [Plugin API](plugin-api.md)
- [x] **Edits to an ArcGIS Feature Service go back to the service**: Layer actions → Save edits to ArcGIS service submits additions, attribute and geometry changes, and deletions through `applyEdits`, validates against the service's capabilities and fields, reconciles partial failures and server-assigned ids, and refuses to retry a write whose outcome it cannot confirm
- [x] **Editable SVG print layouts**: a single-page Print Layout exports to SVG, so the title, legend, colorbar, scale bar, north arrow, and other layout elements open as real vectors in Inkscape or Illustrator for final touches
- [x] **Rasters stretch to what is on screen**: an unclassified raster can recompute its display range from the current viewport by min/max, 5th to 95th percentile, or mean ± 2 standard deviations, and keeps doing so as you pan with the Style panel closed. Discrete raster classes also gained their own color and opacity controls, and any loaded COG layer can be picked as the 3D terrain source
- [x] **Select by Expression can filter a layer, not just select from it**: a validated expression becomes a persistent, project-saved layer filter that composes with time, embed, quick, and rule filters on both engines and in style exports. See [Project format](project-format.md)
- [x] **New ways to find and reach data**: a **Portolan** catalog browser that opens the public Portolan Registry, an OGC **CSW** catalog search that hands WMS, WFS, and ArcGIS results to prefilled Add Data forms, a **USGS NLDI** panel for flowline tracing, hydrolocation, basin analysis, and navigation to gages, dams, and water-quality sites along the network (see [USGS NLDI](user-guide/usgs-nldi.md)), local GLB and glTF model import embedded in the project, and a project gallery that loads more as you scroll
- [x] **A Dimensions plugin** draws CAD-style linear and angular dimension lines whose endpoints snap to vector vertices and stay associated when those vertices are edited
- [x] **Point heatmaps take a color ramp and an attribute weight**, carried through saved styles, style exports, and the automatic legend
- [x] **Links and automation**: coordinate URLs (`?lat=&lon=&zoom=` and compact `?12/40.7/-74.0`) plus Android `geo:` intents open GeoLibre at a place, a `loading=true` parameter exposes screenshot readiness for headless capture (see [Embedding & Sharing](user-guide/embedding.md)), external plugins register AI Assistant tools with plain JSON Schema, and the Python package authors popups, tooltips, marker symbology, and WMS/WMTS bounds (see [Python API](python.md))
- [x] Field Collection takes multiple photos per observation, numeric labels format with thousands separators, the buffer tool runs inward or across the boundary, saved style presets can be renamed, and the Share dialog warns up front that local-file layers will be missing from a shared map

## v3.1: Mapbox and ArcGIS join the rendering engines, a live God's Eye View globe, OAuth sign-in for sharing, and a voice-driven AI Assistant

- [x] **Four interchangeable rendering engines**: alongside MapLibre and Cesium, View → Rendering engine now offers **Mapbox GL JS** and the **ArcGIS Maps SDK for JavaScript** (loaded on demand from a CDN), and the app remembers the last engine across launches. The layer control, default map controls, map-area overlays, GPS, review comments, georeferencing, and sample markers mount on every engine. See [Rendering engines](user-guide/rendering-engines.md)
- [x] **The Mapbox renderer reaches parity**: PMTiles, MBTiles, LiDAR, 3D Tiles, Zarr, Deck.gl layers, 3D models, and DuckDB layers all render on it; marker icons, fill patterns, inverted fills, line decorations, geometry generators, heatmap and cluster renderers, label de-duplication, and data-defined label overrides port across; Identify covers WMS, pixel, and DuckDB layers with hover tips and photo popups; and the Plugins menu, Print Layout atlas, Layer Swipe, Street View, Overture Maps, GeoAgent, Geo Editor, and the Flight Simulator's free camera all run there. See [Mapbox renderer](mapbox-renderer.md)
- [x] **ArcGIS renders in 2D maps and 3D scenes**: native ArcGIS services plus PMTiles, MBTiles, Zarr, and NetCDF grids; 3D scenes with terrain and extrusion, scene zoom and bounds limits, and a nautical scale bar; icons, patterns, and labels on vector tiles; inverted fills, geometry generators, line decorations, and label overrides; raster effects and blend modes; identify popups, hover map tips, geotagged-photo popups, selection, and story-map fades; and the Print Layout atlas. Data plugin controls adapt to the ArcGIS engine. See [ArcGIS renderer](arcgis-renderer.md)
- [x] **A God's Eye View plugin turns the Cesium globe into a live situation room**: USGS earthquakes and CelesTrak satellite orbits as live CZML, keyless NASA FIRMS active fires, public transit from Entur and other providers, public CCTV snapshots and traffic cameras from Austin, New South Wales, Ontario, and DriveBC, TomTom live traffic flow, and AIS vessels, with in-plugin API key entry for the feeds that need one. See [Plugins](user-guide/plugins.md)
- [x] **Sign in with OAuth to share and publish**: the self-hostable server API gains an OAuth Authorization Code flow with S256 PKCE and scoped, expiring personal tokens; the web build signs in for project Share and the Gallery, and the desktop app adds OAuth sign-in with session management. Shares take access roles (view, comment, edit), link expiry, password protection, and revocation. See [Server API](server-api.md)
- [x] **A faster, more capable AI Assistant**: a voice command mode, a sub-second fast path for simple map commands through TypeSafe, an **OpenRouter** provider, live model discovery for Google, Anthropic, OpenAI, and Bedrock, explicit class breaks for `apply_symbology` with the applied stops reported back, plugin tools loaded on demand once there are more than twelve, plugin-contributed system-prompt guidance, and semantic search over the Whitebox catalog that ranks exact tool names first. See [AI Assistant](user-guide/ai-assistant.md)
- [x] **New data plugins**: **Fields of the World** agricultural field boundaries colored by model confidence, **Satellite Embeddings** for browsing and downloading pre-computed foundation-model embeddings such as AlphaEarth and Tessera, **IGN LiDAR HD** for French national point clouds, and an OSM downloader web service
- [x] **Cesium keeps growing**: Zarr layers render on the 3D globe through zarr-cesium, DXF and DWG drawings keep their Z values in 3D, the basemap picker offers Cesium and Mapbox basemaps, and the Ion quick picks add Google Photorealistic 3D Tiles and Asset Depot samples
- [x] **More ways in**: a `?stac=` link opens a STAC catalog or API collection, `?data=` opens LiDAR point clouds, the OGC API - Features form fills its bounding box from the map view, raster TileJSON metadata imports through XYZ sources, and the desktop app draws WMS tiles from servers that do not offer EPSG:3857. A runtime-configured deployment service library lets a hosted build ship its own curated services. See [Adding data](user-guide/adding-data.md)
- [x] **Styling and layer refinements**: continuous raster color ramps take opacity classes, popups have a configurable width and image height, a layer group's contents sort A to Z or Z to A, a style can be pasted from the layer menu and the Style panel, and the Buffer tool can dissolve its result
- [x] **For developers and notebooks**: `getLayers`/`onLayersChanged` on `GeoLibreAppAPI`, `moveLayerGroupToGroup` and `listLayerGroups` on the plugin API, a GeoLens connection that is remembered and auto-connects, and a Python API that arms Identify, toggles controls, and sets the projection. See [Plugin API](plugin-api.md) and [Python API](python.md)
- [x] **Hebrew joins the shipped locales** as a second right-to-left language, and every catalog is complete again after filling 351 missing keys. See [Internationalization](i18n.md)

## v3.2: Point cloud annotation, private S3 buckets, credentials in the OS keychain, and the GIS portals of every US state

- [x] **Label LiDAR points on the map with the new Point Cloud Annotation plugin**: select points with a brush or polygon, assign ASPRS or custom classes with digit hotkeys and class locks, group points into instances, lift polygon layers such as SAM masks or building footprints onto the cloud, and pre-label with Whitebox LiDAR classifiers running in the browser. Oriented 3D boxes come with top, side, and front views, review status, and attributes, alongside 3D polylines, polygons, and keypoints. A streamed COPC can load an area at full detail, labels are saved with the project, and the result exports as a labelled LAS/LAZ rewrite, NumPy arrays, or GeoJSON and Segments.ai cuboids. See [Point cloud annotation](user-guide/point-cloud-annotation.md)
- [x] **Point cloud labelling from notebooks and agents**: `add_lidar`, annotation readers, class schemas, instances, and headless Whitebox pre-labelling with full-file rewrites are available in the Python package and as MCP tools. See [Python API](python.md) and [MCP server](mcp.md)
- [x] **Private S3 buckets open like public ones**: S3 connections take access keys, named profiles, IAM Identity Center (SSO) sign-in, and IAM roles, with a browsable S3 Browser and SQL credentials masked in the UI. See [Cloud Storage](user-guide/cloud-storage.md)
- [x] **Secrets live in the operating system's credential store on desktop**: API keys, tokens, and credentials saved in project files go to the macOS Keychain, Windows Credential Manager, or Linux Secret Service instead of plain settings, and plugins reach the same store through a new `app.credentials` API. See [Plugin API](plugin-api.md)
- [x] **The GIS portals of the United States in one menu**: new US Federal GIS (24 agencies, from the Census Bureau and NOAA to USGS and FEMA), US State GIS (all 50 states and DC), US Local GIS (about 150 cities, counties, and regional agencies), and Tennessee GIS web services, plus an Ocean Data Platform plugin for HUB Ocean's public ocean datasets. See [Web Services](user-guide/web-services.md)
- [x] **WMS in any projection**: the desktop Add Data dialog lets you choose a WMS layer's CRS, servers that only offer projected CRSs are reprojected into Web Mercator on the fly, and `addWmsLayer` takes an optional `crs`. WFS servers without GeoJSON output load through GML, and ArcGIS MapServer sublayers split into separate layers you can browse in the Browser panel. See [Adding data](user-guide/adding-data.md)
- [x] **Reuse styles by layer name**: Project → Export → Export Layer Styles writes every layer's style to one JSON file keyed by layer name, Import Layer Styles restyles matching layers in one undo step, and a Startup setting auto-applies a styles file to each matching layer as it is added. Plugins get `importLayerStyle` to do the same. See [Styling](user-guide/styling.md)
- [x] **Layer organization**: the on-map layer control shows layer groups, a KML/KMZ file's layers are grouped under a group named after the file, and Add Vector Layer layers convert into native GeoJSON layers for full styling and editing
- [x] **For deployments and sharing**: a `deployment.json` v1 schema with a lenient parser lays the groundwork for one deployment policy file, a deployment can rename the app in the toolbar and tab title, a `?plugin=` deep link activates a built-in plugin, and project owners can transfer ownership of a shared project with deletion protected. See [Deployment Policy](deployment-policy.md)
- [x] **More everywhere**: MapLibre-control plugins run on the ArcGIS renderer, LiDAR overlay graphics draw as overlay layers, the Satellite Embeddings plugin visualizes Tessera v1.1, the Python `Map` saves identify and control state, and **Azerbaijani** joins the shipped locales with all 20 catalogs complete. See [Internationalization](i18n.md)

## v3.3: Line of sight, MGRS grids and coordinates, SQL Server, compare-and-restore project history, and a plugin ecosystem that docks, verifies, and extends the menus

- [x] **Line-of-sight analysis**: pick two points on the map and see an interactive line of sight between them over the terrain
- [x] **MGRS, USNG, and any-EPSG coordinates**: coordinate readouts in MGRS/USNG or any EPSG code, grid-reference search, an MGRS/USNG grid overlay, and grid references in Set View. See [Map tools](user-guide/interface.md)
- [x] **SQL Server and Azure SQL on desktop**: an Add Data source, an editable data source in the sidecar, save-back of edits, and a Browser panel for tables. See [Adding data](user-guide/adding-data.md)
- [x] **Compare project snapshots and restore single layers**: the project history shows what changed between snapshots, lets you bring back one layer instead of the whole project, and says when autosave is paused for a large project. See [Projects](user-guide/projects.md#project-history-and-crash-recovery)
- [x] **Editable layer metadata with STAC Item export**: edit a layer's metadata, export it as a STAC Item, see a service layer's source in its Metadata dialog, and let plugins add metadata
- [x] **Edit from Identify**: Edit geometry and Edit attributes on Identify results, WMS GetFeatureInfo HTML tables read into fields, non-queryable WMS layers skipped, and WMS exceptions shown as errors
- [x] **Export 3D-extruded layers as glTF, OBJ, or STL models** for use in 3D modeling and printing tools
- [x] **An interactive histogram for the raster display stretch**, so you can see the distribution while adjusting the min and max
- [x] **S3 projects**: open projects straight from the S3 Browser, which stays open across project loads and can open at startup. See [Cloud Storage](user-guide/cloud-storage.md)
- [x] **A calmer, clearer interface**: unified toast notifications with a Report issue action, layer-failure and tile-health toasts on the Cesium and ArcGIS engines, a command palette that reaches individual tools, a color vision preview, and starter projects in New Project
- [x] **A plugin ecosystem that docks and verifies**: Historical Imagery, Timelapse, Overture, Basemaps, GeoAgent, Layer Swipe, Elevation Profile, and USGS LiDAR panels dock in the side panel and follow the dark theme; registry installs are verified against the published bundle hash and honor the registry blocklist; plugins can add items to built-in toolbar menus, keep project state through credential stripping, use the host proj4 and WFS APIs, and get a native fetch with a cookie jar on desktop; a `?plugin=` link opens registry plugins behind a trust prompt; external plugins group under Plugins → Installed. A new USGS 3DEP elevation (DEM) plugin joins the catalog. See [Plugin API](plugin-api.md)
- [x] **For Python and AI agents**: `geolibre-mcp` can drive the open desktop map, author filters, labels, plugin state, and story maps, and run live processing. See [MCP server](mcp.md) and [Python API](python.md)
- [x] **For deployments and servers**: deployment.json loads before first paint and from the desktop config directory, the Docker image generates a validated deployment.json at boot and enforces sidecar, AI, and plugin policy, and the server API gains shares with link role, expiry, and password, per-org OIDC federation and trusted-header sign-in, per-org security policy, and SCIM 2.0 provisioning. See [Deployment Policy](deployment-policy.md) and [Server API](server-api.md)
- [x] **Complete catalogs, and a zoom preference**: every locale catalog is complete and plugins can ship their own translations, and a Map Preferences option turns off zooming to newly added layers. See [Internationalization](i18n.md)
- [x] **Vercel AI Gateway in the AI Assistant**: one `AI_GATEWAY_API_KEY` authenticates Chat Completions requests to the gateway, and a model picker lists its public, keyless model catalog. See [AI Assistant](user-guide/ai-assistant.md)

## v3.4: Object-based image analysis, spaceborne LiDAR from ICESat-2 and GEDI, turn-by-turn navigation, and ArcGIS services you can fully edit

- [x] **Object-Based Image Analysis workbench**: segment imagery into objects in the browser (seeded region growing or Felzenszwalb) or in the sidecar (native SLIC and Felzenszwalb), by map view or overview for large images; measure objects, build a multilevel hierarchy with context features and class inheritance, label training and validation samples, classify with a random forest, rules, or fuzzy rulesets in a process tree, assess accuracy, apply the workflow to other images, export the classification as a raster, and save it all with the project. eCognition rule sets, objects, samples, classes, and features import directly. See [Object-Based Analysis](user-guide/obia.md) and [Coming from eCognition](user-guide/obia-ecognition.md)
- [x] **Spaceborne LiDAR from ICESat-2 and GEDI**: Add Data reads ATL06/ATL08 and GEDI L2A/L2B/L4A granules in the browser as footprint layers, streams ICESat-2 ATL03 photons lazily for just the map view, and draws an along-track profile of a footprint layer; `add_icesat2` / `add_gedi` and an MCP tool do the same from Python
- [x] **NASA Earthaccess plugin**: search NASA's Common Metadata Repository for datasets and granules over the map view and a date range, draw granule footprints, and download granules with an Earthdata Login token, opening ICESat-2 and GEDI granules straight on the map. See [Web Services](user-guide/web-services.md#nasa-earthaccess)
- [x] **Dynamical weather data**: a Web Services plugin for dynamical.org's forecast and analysis datasets, including the GRIB-backed virtual stores through an in-browser GRIB2 decoder, a forecast run picker by day and cycle time, and a time-series chart of a variable at a clicked point. See [Web Services](user-guide/web-services.md#dynamical)
- [x] **Turn-by-turn navigation with voice guidance**: plan a drive, bike, or walk route through optional stops, then follow it with a tracking camera, a maneuver banner with lane guidance, spoken announcements, arrival time, and automatic rerouting, or replay it as a simulated drive
- [x] **ArcGIS feature services you can fully edit**: sign in with ArcGIS (OAuth PKCE) for secured services, edit attributes with coded-value and range domains and subtypes, manage attachments, and browse and edit related records and their attachments; the ArcGIS engine also draws the flat map in Spilhaus, Equal Earth, Robinson, polar, or any custom projection. See [ArcGIS editing](arcgis-editing.md)
- [x] **More of GeoLibre on the Cesium globe**: plugin panels run on the globe through a recording control facade, plus LAS/LAZ, EPT, and view-streamed COPC point clouds, Deck.gl Layer builder records, Street View, USGS 3DEP, NLDI, Reverse Geocode, five more catalogs, richer label placement, and any Cesium Ion terrain asset as the terrain source
- [x] **New data sources and catalogs**: administrative boundaries from geoBoundaries, an ArcGIS Portal browser, a Sentinel-2 Explorer with a time slider over a tile's scenes, and the Fields of the World 2nd Edition field boundaries. See [Web Services](user-guide/web-services.md)
- [x] **Styling and layer management**: custom point markers from PNG, JPEG, and GIF images, standard deviation and geometric interval classification with the method in the legend, a WMS layer's legend in the Style panel, a height offset for 3D Tiles, a compact Layers panel view, bookmarks saved in the project, and an Image control in the Controls menu
- [x] **Startup layers and shareable interface files**: a layers file seeds every new project with URL- or path-referenced layers, and Settings → Interface exports and imports the language, layout, theme, and profile from a file or URL. See [Settings](user-guide/settings.md)
- [x] **For Python, AI agents, and embedders**: read-only map previews in MCP clients that support MCP Apps, `getLayerFeatures`, `getDrawnFeatures`, and a `featuresChanged` event in the embed API, plugins that can read the active map tool, and a configurable GeoLibre base URL in the Chrome extension. See [MCP server](mcp.md) and [Embedding](user-guide/embedding.md)

## v3.5: The map in other coordinate systems and planetary grids, ArcGIS feature templates and contingent values, organization geocoders, and story map presentations

- [x] **The MapLibre map in other coordinate systems**: draw the flat map in another CRS, including the planetary grids used for the Moon, Mars, and other bodies, with WMS basemaps rendered by the server in the requested CRS. See [MapLibre renderer](maplibre-renderer.md)
- [x] **ArcGIS editing that follows the service's rules**: pick one of a layer's published feature templates for new features, and edit with its contingent values enforced in the attribute table, on every save, in related records, and on nonhosted ArcGIS Enterprise services. See [ArcGIS editing](arcgis-editing.md)
- [x] **Organization ArcGIS geocoders**: add your organization's ArcGIS GeocodeServer locators in Settings → Geocoding and use them for place search, batch geocoding, address import, and reverse geocoding, with type-ahead suggestions, chosen search and result fields, and a review step before results are accepted. See [Settings](user-guide/settings.md)
- [x] **More data, in more places**: ArcGIS vector tile packages (VTPK) and tile packages (TPKX), MBTiles in the web app, PostGIS layers on Android and iOS rendered in-process without Martin, and COPC, LAZ, and EPT point cloud assets from STAC catalogs. See [Adding data](user-guide/adding-data.md)
- [x] **Interactive story map presentations**: play a story automatically with a per-chapter stay duration, pause to explore the map and return to the chapter view, step between chapters, and mark up the map live with markers, text, and lines while presenting. See [Story maps](user-guide/storymaps.md)
- [x] **A smoother workspace**: bottom panels can sit under the map so the side docks keep their full height (on by default), the Processing menu has a search box, Delete removes the selected layer, the map pans and rotates straight through an open context menu, the web address keeps the current map view, the web app offers a reload when a new version is deployed, and every locale catalog is complete again
- [x] **For plugins, AI, and embedders**: the AI Assistant can turn on an installed plugin and use its tools in the same turn; plugins gain OAuth sign-in, request headers for authenticated tile services, vector tile layers, GeoJSON layer updates and removal, layer visibility, Geo Editor session events, control panels they can open, and URL parameters of their own; and a `layout=viewer` embed can opt into drawing. See [Plugin API](plugin-api.md) and [Embedding](user-guide/embedding.md)
- [x] **In v3.5.1**: Model Builder gains loops (Iterate Features, Iterate Rasters, Collect Results) and conditional branches (Conditional Switch, Branch Merge) that keep the graph acyclic, and they carry over to the Python export. See [Model Builder](user-guide/model-builder.md)
- [x] **In v3.5.1**: the globe shows the real night sky, with about 5,000 stars and the Milky Way placed by the current sidereal time and optional constellation lines; the arrow keys move between the top menus; shared maps can open Measure and Minimap collapsed, with Measure in the units you choose; and plugins can read the map's CRS and hear when it changes. See [Plugin API](plugin-api.md)
- [x] **In v3.5.2**: XYZ layers accept the TMS-style `{-y}` row placeholder in a tile URL or TileJSON, as QGIS does; services saved from Add Data appear in the Browser pane right away and built-in presets can be deleted and restored; and blocking Python methods such as `fly_to()` and `identify()` work outside Jupyter, for example from a worker thread in a Shiny app. See [Adding data](user-guide/adding-data.md) and [Python](python.md)

## v3.6: India GIS portals, point clouds and private S3 for plugins, async Python, and richer notebooks

- [x] **India GIS**: a catalog plugin under Plugins → Web Services that lists open boundary and municipal datasets for India from DataMeet, GADM, and geoBoundaries. Pick a region and a portal, then add layers to the map or download the data. See [Web Services](user-guide/web-services.md).
- [x] **Point clouds and private S3 for plugins**: external plugins can add LAS, LAZ, COPC, and EPT data as regular GeoLibre LiDAR layers, decode them with the host's own `maplibre-gl-lidar`, and read objects from private S3 buckets through presigned URLs without receiving the secret key, so install only plugins you trust with the buckets your S3 connections cover. See the [Plugin API](plugin-api.md).
- [x] **Async Python**: every blocking `Map` command now has an awaitable `*_async()` twin, such as `fly_to_async()` and `get_center_async()`, that runs directly on the event loop in hosts such as Shiny for Python. See [Python](python.md).
- [x] **A raster and vector example notebook**: `Explore_GeoLibre.ipynb` walks through COGs, DEM analysis, live earthquake data, spatial joins, and 3D extrusions in the Notebook panel, backed by new `add_tile_layer`, `add_cog`, `add_raster`, and `run_whitebox_tool` kernel commands. See [Notebook Panel](notebook.md).
- [x] **Larger editable database layers and cancellable COG conversion**: editable PostGIS and SQL Server layers now open up to 1,000,000 features by default, adjustable with `GEOLIBRE_DB_MAX_FEATURES`, and browser GeoTIFF-to-COG conversion runs in a worker you can cancel while the interface stays responsive.
- [x] **In v3.6.1**: a `?crs=` link parameter and `app.setMapCrs()` set the map CRS from a link or a plugin; the OSM Downloader gains fallback relays, a persistent preview, and GeoJSON and GeoParquet export; plugins can claim dropped files through file handlers and write into a folder the user picked; and the MCP server's `live_*` tools now cover querying, Whitebox, Model Builder, and snapshots on an open desktop window. See [Embedding](user-guide/embedding.md), the [Plugin API](plugin-api.md), and [MCP server](mcp.md).

## v3.7: Indoor maps with a floor picker, IMDF and IndoorGML import, I3S Building Scene Layers, and JAXA Earth data

- [x] **Indoor maps**: open an IMDF venue archive as a ready-made 3D venue, or an OGC IndoorGML building as extruded cells and its navigation network, then move between floors with an on-map Floor picker that shows one floor, a cutaway of the floors below, or all of them, and click a room to go to its floor. A Berlin Hauptbahnhof OpenStreetMap sample and Apple's Dinoseum venue are one click away. See [Indoor maps](user-guide/indoor-maps.md)
- [x] **Stacked floors from data**: an extrusion base can now come from a field, a scale, or an expression, and a floor height stacks every floor of a building from its `level` attribute in a single layer. See [Styling](user-guide/styling.md)
- [x] **I3S scene layers and Building Scene Layers**: ArcGIS I3S scene layers draw again on deck.gl, and Building Scene Layers (BIM) load with discipline and category toggles; hosted ArcGIS tiled imagery layers that cache raw LERC tiles now draw through the ArcGIS SDK's ImageryTileLayer. See [Adding data](user-guide/adding-data.md)
- [x] **JAXA Earth**: a Web Services plugin that browses the JAXA Earth API's 119 Earth observation datasets, from AW3D30 elevation to GSMaP precipitation and land surface temperature, and adds a band at a chosen date as a color-mapped layer with a date stepper. See [Web Services](user-guide/web-services.md#jaxa-earth)
- [x] **Better cartography and measurement**: line opacity, dashes, and blur in the layer style (also applied from imported Mapbox styles); a print layout page background for dark maps and a footer that fits; and field-calculator, story map, and processing distances and areas measured on the ellipsoid instead of a sphere. See [Styling](user-guide/styling.md) and [Print Layout](user-guide/print-layout.md)
- [x] **Deployment controls**: administrators can turn off the Regional basemaps served from mainland China (an opened project that selects one now asks first), point the OSM Downloader at their own Overpass endpoint, save projects straight to the project server, open a plugin panel on startup, and give plugins a file-read allowlist. See [Deployment Policy](deployment-policy.md)
- [x] **For plugins**: data opened by URL with `?data=` or the embed `addData` command is offered to plugin file handlers, which can claim zips without an extension or declare their own `dataType`. See [Plugin API](plugin-api.md)

## v3.8: QGIS and QField projects with their forms and symbology, RTK GNSS on Android, richer STAC and Planetary Computer search, and Model Builder samples

- [x] **QGIS and QField projects, complete**: importing a QGIS project now brings each layer's attribute form (Value Map, Range, Checkbox, Date/Time, Hidden, and UUID widgets, Value Relation and Relation Reference dropdowns, aliases, required fields, defaults, form sections, and photo fields), its categorized, graduated, and rule-based symbology, and GeoPackage tables without geometry as table layers whose linked records fill relation dropdowns live, so a project prepared for QField collects data the same way in GeoLibre. See [Projects](user-guide/projects.md#importing-a-qgis-project)
- [x] **Bluetooth GNSS and RTK on Android**: the Android app connects to a paired Bluetooth GNSS receiver directly and feeds it RTK corrections from an NTRIP caster (NTRIP 1.0 and 2.0, optionally over TLS), so a survey-grade rover needs no second app. See [GPS Tracking](user-guide/field-collection.md#rtk-corrections-ntrip)
- [x] **STAC search by shape**: the STAC browser searches by a drawn point, line, or polygon, a selected feature, or a file, with an optional buffer, a date sort, a maximum cloud cover, and band renderings. See [STAC Catalogs](user-guide/web-services.md#stac-catalogs)
- [x] **Planetary Computer, connected**: date-range mosaics, restyling after add, Identify on pixel values, scene stacks on the Time Slider, and Python and MCP authoring, with AI Assistant layers listed in the panel. See [Planetary Computer](user-guide/data-integrations.md#planetary-computer)
- [x] **Earthdata GIS**: results load as you scroll, and an image service's card picks one of its published raster functions (such as NDVI), which can be switched on a layer already on the map. See [Earthdata GIS](user-guide/web-services.md#earthdata-gis)
- [x] **Model Builder samples**: a Samples menu opens six ready-to-run workflows, from DEM stream networks and Strahler order to terrain derivatives and route stations near cities, with their sample data. See [Model Builder](user-guide/model-builder.md#sample-workflows)
- [x] **AI Assistant**: TrustedRouter joins the providers, and a managed deployment can switch on keyless Parallel web search. See [AI Assistant](user-guide/ai-assistant.md)
- [x] **For plugins**: `app.readPluginAsset()` reads files shipped in a plugin's own bundle, and `app.setUrlRequestHeaders()` sends headers such as `Authorization` for tiles a plugin draws itself. See [Plugin API](plugin-api.md)

## v3.9: Sign in with ChatGPT, an AI Assistant that keeps the conversation, Gallery collections, Summarize within, and Traditional Chinese

- [x] **Sign in with ChatGPT**: the desktop AI Assistant can use your ChatGPT plan instead of an API key. Sign-in runs in the system browser, the tokens stay in the system keychain, and Settings shows the signed-in account, a link to usage, and sign-out. See [AI Assistant](user-guide/ai-assistant.md#signing-in-with-chatgpt-desktop)
- [x] **An AI Assistant that keeps the thread**: switching profiles or models mid-conversation carries the conversation over to the new provider instead of starting empty, a `set_view` tool moves the camera to an exact center, zoom, rotation, and tilt, and the panel shows which profile is the default. See [AI Assistant](user-guide/ai-assistant.md)
- [x] **Gallery collections**: Open from Gallery has a Collections tab that browses public collections from share.geolibre.app and opens their projects in place. See [Gallery](gallery.md)
- [x] **Summarize within**: a client-side Vector tool counts the features of another layer inside each polygon, summarizes a numeric field (sum, mean, min, max), and measures how much of each polygon other polygons cover, without double-counting overlaps. See [Processing](user-guide/processing.md)
- [x] **Number columns that read like QGIS**: the attribute table right-aligns number columns, rounds floating-point noise for display only (the raw value stays in the tooltip, sorting, editing, and export), and shows missing values as NULL. See [Attribute Table](user-guide/attribute-table.md)
- [x] **Terrain beyond your DEM**: a custom COG DEM can be surrounded, and its no-data gaps filled, by the global terrain instead of a flat plain
- [x] **More from QGIS projects**: WMS and XYZ layers and remote GeoParquet now import from a QGIS project, which also reads its default view. See [Projects](user-guide/projects.md#importing-a-qgis-project)
- [x] **Traditional Chinese**: the interface ships in Traditional Chinese for Taiwan, Hong Kong, and Macau, bringing it to 23 translations beyond English. See [Internationalization](i18n.md)

## v3.10: A touch-first mobile shell, ArcGIS Pro projects in full, GeoPDF in and out, and browser-native routing, statistics, and SAR

- [x] **A touch-first mobile shell**: a touch UI mode (Auto, Touch, or Desktop in Layout settings) brings 44 px targets, a map-first phone layout with a bottom navigation dock and draggable bottom sheets, drill-down menus, long-press context sheets, a wider identify radius, haptics, and Android back-button handling. In the field, a center crosshair drops points where the map is aimed or at the GPS fix, a GPS readout shows accuracy and keeps the screen awake, and features open as attribute cards. See [Field Collection](user-guide/field-collection.md)
- [x] **ArcGIS Pro projects in full**: importing an `.aprx` asks which map to bring in when it holds several, opens hosted feature layers and File Geodatabase layers (desktop), turns unique value and class breaks renderers into exact rules, and offers a Locate folder step for layers whose data has moved. A `.lyrx` layer file restyles a vector layer directly. See [Projects](user-guide/projects.md#importing-an-arcgis-pro-project)
- [x] **GeoPDF in and out**: Print Layout exports georeferenced PDFs that GIS tools place on the map (a flat Earth view; tilted maps, zoomed-out globes, and Moon or Mars projects export plain PDFs), and a GeoPDF's map frames open as image layers in their real place. See [GeoPDF](user-guide/print-layout.md#geopdf)
- [x] **Print Layout, freely arranged**: an inset locator map with its own basemap, coordinate grids in DMS, decimal degrees, UTM, or MGRS, and an Arrange mode that moves and resizes the map, inset, title, legend, scale bar, north arrow, and footer. An Atlas export can now be cancelled. See [Print Layout](user-guide/print-layout.md)
- [x] **Routing, statistics, and SAR in the browser**: ordered-stop routing, closest facility, and service areas over your own line layer; OLS and GWR regression, DBSCAN and HDBSCAN clustering, and kriging cross-validation; every classic raster tool without the sidecar; and change detection plus SAR tools (dB conversion, Lee filters, dual-pol RGB, flood mapping). See [Processing](user-guide/processing.md)
- [x] **Precise editing**: topology autofix for polygon overlaps and gaps, COGO digitizing from bearings and distances, boundary tracing, a snapping tolerance, and linear referencing with measured routes. GeoEditor feature properties include the layer's own fields, configurable in **Settings → GeoEditor**, and **Project → Save layer edits to source files...** writes edits back to GeoJSON, GeoPackage, PostGIS, SQL Server, or ArcGIS feature services in one pass. See [Processing](user-guide/processing.md)
- [x] **A command palette that finds things**: `Ctrl`/`Cmd` + `K` now finds layers by name, features by attribute value, and places by name, and jumps the map to the one you pick. See [Command palette](user-guide/interface.md#command-palette-and-keyboard-shortcuts)
- [x] **Cartography**: polygons label once inside their largest part, contour-style line labels cut the line under each value, and PMTiles line layers draw flow arrows. The Attribute Table gains multi-column sorting, per-column filters, and Find & Replace, and graduated symbology shows a distribution histogram. See [Styling](user-guide/styling.md)
- [x] **Live MCP from the desktop app**: with **Settings → Startup → Allow AI agents to drive the map** on, the desktop app, except the Mac App Store build, hosts the live MCP relay itself, with no JupyterLab needed. See [MCP server](mcp.md#how-the-live-relay-is-found)
- [x] **Zarr data cubes and the browser extension**: Identify and pixel time series work on Zarr cubes, and the browser extension ships for Firefox and detects FlatGeobuf, GPX, KML/KMZ, Zarr, STAC, 3D Tiles, ArcGIS image and map services, and WCS links. See [Browser extension](user-guide/chrome-extension.md)
- [x] **Across engines and platforms**: ArcGIS 3D scene layers and measurement, Mapbox COG DEM terrain, Cesium video and DuckDB layers, terrain from projected (UTM and national-grid) COG DEMs, a signed desktop auto-updater, and self-hosted server accounts with email verification, MFA, audit logs, and storage quotas. See [Rendering engines](user-guide/rendering-engines.md)
- [x] **Offline basemap packages in the native apps (v3.10.1)**: Offline Basemap saves extracted and opened PMTiles into app-managed storage that survives a restart, with verify, rename, export, and delete, and it can extract an area and zoom range from a local MBTiles file into the same catalog. See [Offline basemap](user-guide/projects.md#offline-basemap)
- [x] **Edge lengths on selected polygons (v3.10.1)**: **Edit → Show edge lengths** labels each side of the selected polygons with its length, corner to corner, so a parcel's frontage reads at a glance. It is available on the MapLibre and Mapbox maps. Labels are omitted above 2,000 sides or 50,000 polygon ring positions; reduce the selection or simplify dense geometry to see them. See [Attribute Table](user-guide/attribute-table.md)
- [x] **Refreshable SQL query snapshots from Python and MCP (v3.10.1)**: `Map.add_sql_query_layer` and the matching MCP tool author a SQL Workspace query layer with an embedded result that **Refresh** re-runs against the project's other layers. See [MCP server](mcp.md)
- [x] **Managed data import copies on iOS (v3.10.1)**: The managed-copy adapter copies GeoPackage, MBTiles, raster, and GeoJSON imports into app storage for reopening after a restart. Physical-device verification, including provider-specific behavior, remains outstanding. See [iOS](ios.md)

## v3.11: Op-level real-time collaboration, an offline edit outbox, OGC API Processes and Coverages, and building shadows

- [x] **Op-level real-time collaboration**: sessions now sync edit by edit over a shared Yjs document instead of whole-project snapshots, both relays keep and persist the authoritative document, each participant gets their own undo history, and a signed-in server API account can join as itself. Older relays fall back to snapshots. See [Collaboration](collaboration.md)
- [x] **An offline edit outbox with conflict-aware sync**: saving edits to PostGIS, ArcGIS Feature Services, GeoLens, or GeoPackage queues only the changed features and syncs them later if the source is unreachable. Features changed on both sides wait in a **Pending edits** dialog to keep yours, keep the source's, or decide later. See [Offline edit sync](user-guide/offline-edit-sync.md)
- [x] **OGC API Processes**: discover and run remote processes from Processing, with schema-based or raw JSON inputs, layer data as inputs, synchronous or asynchronous jobs that can be resumed and dismissed, and results downloaded or added to the map. See [Data formats](data-formats.md)
- [x] **Numerical coverages from OGC API Coverages and WCS 2.0.1**: import bounding-box and time or axis slices as GeoTIFF or CoverageJSON raster snapshots that keep their real values, and load WCS 2.0.1 subsets alongside WCS 1.0.0. See [OGC API Coverages](data-formats.md#ogc-api-coverages-numerical-snapshots) and [WCS](data-formats.md#wcs-raster-subsets)
- [x] **Building shadows and cut and fill**: new 3D terrain tools simulate building shadows at a date and time, hours of direct sun, and clear-sky insolation from extruded footprints (OpenStreetMap and Overture heights work as-is), and compute cut, fill, and net volume against a plane or a second surface. Browser raster tools now run on a Web Worker with progress and Cancel. See [Processing](user-guide/processing.md)
- [x] **Faster, smarter local routing**: turn restrictions and turn costs for shortest path, closest facility, and service areas, with graph searches in WebAssembly on a background worker. See [Processing](user-guide/processing.md)
- [x] **A viewshed that sees the horizon**: the right-click viewshed models Earth curvature and atmospheric refraction, like the Line of Sight tool. See [Map controls](user-guide/map-controls.md)
- [x] **Live MCP in every desktop build**: the Live MCP relay now runs in the Tauri shell itself, so AI agents can drive the open map with no Python runtime, including the Mac App Store build. See [MCP server](mcp.md)
- [x] **More from Python and MCP**: `Map` and environment variables show or hide the toolbar, Layers and Style panels, and status bar, `GEOLIBRE_RENDERER` picks the rendering engine, and styled ArcGIS VectorTileServer layers and validated ArcGIS raster caches can be authored from Python and MCP. See [Python package](python.md)
- [x] **Rasters and data cubes that just open**: an overview-less GeoTIFF explains why it is slow and offers a one-click COG conversion, and saved Icechunk layers reopen on MapLibre, ArcGIS, and Cesium with their variable, slice, and styling. See [Web services](user-guide/web-services.md)
- [x] **Pin and compare, and SQL help from the assistant**: **Edit → Pin feature to compare** shows how each hovered feature differs from the pinned one, and the SQL Workspace's **Fix** and **Explain** buttons draft a request to the AI Assistant with the query, the error, and the engine. See [Attribute Table](user-guide/attribute-table.md) and [SQL Workspace](user-guide/sql-workspace.md)

## v3.12: Every built-in plugin on the Cesium globe, measuring and buffering on the true ellipsoid, a credential broker for shared maps, and MCP App previews that write back

- [x] **Every built-in plugin on the Cesium globe**: the remaining built-in plugins now run on the Cesium 3D globe, including Timelapse (also on ArcGIS), Dynamical, Overture Maps, Sentinel-2 Explorer, and USGS LiDAR, and projected and regional Zarr layers carried over from a 2D map draw in place. See [Plugins](user-guide/plugins.md)
- [x] **Measuring and buffering on the true ellipsoid**: the Measure tool's distances, areas, circles, and terrain readouts, plus buffers, circles, antenna sectors, points along geometry, Geometry Generator buffers, and STAC search areas, are computed with GeographicLib on the active body's ellipsoid (WGS 84 on Earth, IAU 2000 on Mars) instead of a mean-radius sphere. See [Processing](user-guide/processing.md) and [Map controls](user-guide/map-controls.md)
- [x] **A credential broker for shared maps**: the projects server and the self-hosted container can hold an API key server-side and proxy a shared map's requests through it, with host, origin, and method allowlists, rate limits, and monthly caps, so a shared map can use a keyed service without exposing the key. The Share dialog checks brokered layers, and a capped or revoked broker raises a layer warning. See [Server API](server-api.md#credential-broker)
- [x] **MCP App previews you can inspect and write back from**: in-chat map previews gain a Layers drawer with visibility toggles and zoom to layer, legends and colorbars, consent-gated remote GeoJSON and public ArcGIS layers, bookmarks, and a graticule, and a deliberate **Save** writes the camera, layer visibility, and bounded style changes back to the `.geolibre.json` file with stale-file protection. See [MCP server](mcp.md#in-chat-map-previews)
- [x] **Publish to GeoLens**: the GeoLens plugin turns the open project into a GeoLens map, with a per-layer plan, an Analyze check, and republishing that updates the same datasets and map. See [Publish a map to GeoLens](user-guide/web-services.md#publish-a-map-to-geolens)
- [x] **Per-feature map image export**: **Project → Export feature images…** saves a cropped map image for every feature (or the selected ones) in a vector layer, with an optional binary or cutout mask, a bounding-box sidecar, and a manifest, all in one ZIP, ready for machine-learning training sets
- [x] **A time slider histogram**: the Time Slider draws a feature-count histogram behind its axis, with a draggable, resizable time window across every time-bound vector and KML layer
- [x] **Arrows to off-screen features**: an opt-in map setting draws arrows with counts along the map edge toward selected features outside the view, optionally including related features that share a field value, and a click jumps to them
- [x] **Group-specific deployment policies and saved PostGIS views**: organization administrators can assign a full deployment policy to a group, applied after sign-in by priority, and the sidecar can enforce server-stored PostGIS saved views that limit a request to a set of rows and columns. See [Group-specific deployment policies](deployment-policy.md#group-specific-deployment-policies) and [Saved view definitions](server-api.md#saved-view-definitions-sidecar-postgis)
- [x] **Structured search for organization locators**: ArcGIS GeocodeServer locators that publish several address fields get a multi-field search form in place search and a field-to-column mapping in batch geocoding. See [Organization locators](user-guide/data-integrations.md#organization-locators)
- [x] **Editing and live-feed touches**: the GeoEditor gains a **Delete Ring** tool that removes polygon holes, and God's Eye View's Live Flights and Military Flights can draw aircraft as 3D models, nearby or everywhere. See [Plugins](user-guide/plugins.md)

## v3.13: CityJSON city models, reactive parameterized apps, a headless CLI, and AI that checks its own maps

- [x] **CityJSON city models**: **Add Data → CityJSON Layer** loads CityJSON 1.1 and 2.0 files and URLs as 3D surfaces or as footprints extruded to their heights, reprojected from the embedded or chosen CRS. Pick the level of detail, draw geometry instances, surface groups, points, and lines, shade surfaces and use the model's own material colors, drop a `.city.json` file straight on the map, and see a report of anything that was not drawn. See [Adding Data](user-guide/adding-data.md)
- [x] **Reactive, parameterized geospatial apps**: projects can declare app parameters (number, select, boolean, date range, and area of interest) and bind them to derived layers built by a vector tool, a SQL query, or a Model Builder graph. A dependency graph recomputes only what a change affects, and the controls work both while authoring and in published `layout=viewer` apps. See [Project format](project-format.md)
- [x] **A headless `geolibre` CLI for CI/CD**: the Python package ships a `geolibre` command with `run` (execute a project pipeline or model with parameter overrides), `render` (PNG, SVG, GeoPDF, or a multi-page atlas), `convert`, `validate` (structure, geometry, missing files, credential leaks, reactive cycles), and `diff` (structural and pixel-level visual regression)
- [x] **AI that checks its own maps**: the AI Assistant can capture the map and audit its cartography (basemap contrast, clipped extents, label crowding, polygon occlusion), verify a layer's sanity after a step, and export the session as a reproducible Jupyter notebook. An opt-in local WebGPU tier runs a model and SAM segmentation in the browser with no key, and Anthropic profiles point Claude Pro and Max subscribers to Live MCP. See [AI Assistant](user-guide/ai-assistant.md)
- [x] **Live MCP tools for installed plugins**: `live_list_plugins`, `live_set_plugin_active`, and `live_call_plugin_tool` let an external MCP client discover installed plugins, turn them on, and call their assistant tools through the consent-gated desktop relay. See [MCP server](mcp.md#live-desktop-map)
- [x] **A faster engine for big vector data**: large layers keep their features in columnar GeoArrow storage outside the project store, are tiled straight to vector tiles without a GeoJSON round trip, materialize GeoJSON only when a feature is needed, and record edits as compact undo diffs. On the desktop, native `local-vector://` and `local-lidar://` protocols stream vector tiles from local GeoPackage, GeoParquet, FlatGeobuf, and Shapefile files and serve multi-GB point clouds with HTTP range reads
- [x] **Workspace modes and smart styling on drop**: a toolbar switcher sets the workspace up for an Explorer, Analyst, Cartographer, 3D and Remote Sensing, Field, or Developer role, and a dropped vector layer gets a classification, ramp, outline, and labels chosen from its data, with a floating card to adjust opacity, ramp, and labels or undo it
- [x] **Warehouse pushdown and streaming layers**: connector primitives compile viewport, H3, and A5 queries for BigQuery, Snowflake, Databricks, MotherDuck, and ClickHouse, and a `streaming` layer type draws live WebSocket, SSE, MQTT, and OGC SensorThings feeds with trails, time windows, and geofence alerts on every rendering engine
- [x] **Export as lightweight HTML**: **Project → Export → Export as lightweight HTML…** writes a page that draws the map with MapLibre GL JS directly, with the app's symbology, labels, popups, legend, filters, and zoom ranges, so readers see the map without loading the whole app
- [x] **Basemap labels in your language, and Polish**: vector basemap place labels follow the interface language (or a language you pick in Change Basemap), falling back to the style's own label where no translation exists, and the interface gains a Polish translation
- [x] **More GNSS receivers**: GPS Tracking and Field Collection connect to Bluetooth LE receivers (Android and desktop, with NTRIP corrections) and to TCP NMEA streams, including `gpsd` and RTKLIB, in the desktop app. See [GPS Tracking & Field Collection](user-guide/field-collection.md)
- [x] **A FOSS Android build**: the Android app drops Google Play Services for AOSP location and omits Play's dependency block, with a CI check, ready for F-Droid and IzzyOnDroid and for de-Googled devices. See [Android](android.md)
- [x] **Iceberg tables from STAC**: STAC assets typed as Apache Iceberg are recognized and added to the map through the DuckDB Iceberg reader. See [Cloud storage](user-guide/cloud-storage.md)
- [x] **A broader plugin API**: external plugins can run sandboxed in a Worker or iframe with declared permissions and host allowlists, add PMTiles layers (with request headers and retries), register custom tile protocols, draw deck.gl layers on the shared interleaved overlay, read, follow, and set the Time Slider, and open Icechunk repositories with `addZarrLayer`. See [Plugin API](plugin-api.md)

## v3.14: Textured CityGML, a coordinate system explorer, GPU raster shaders and linked dashboards, and several projects open at once

- [x] **CityGML and textured city models**: the CityGML / CityJSON Layer entry now reads CityGML 3.0 and implicit geometries and materials, opens a city model from a ZIP with its texture images and drapes the textures on the triangulated faces, lets you choose the appearance theme to draw, and loads a multi-layer model as a layer group. See [Data formats](data-formats.md)
- [x] **A coordinate system explorer**: every CRS field gains a globe button that opens a searchable registry of EPSG and ESRI coordinate systems, browsable by type and by place, with each system's area of use drawn on a globe and favorites and recent picks kept for next time; the status bar shows the active map CRS
- [x] **Several projects open at once**: **New window** (`Ctrl/Cmd+Shift+N` on the desktop) opens another workspace window, or a browser tab on the web, and on the desktop **Open in new window** on recent projects and project files opened from the OS get their own window too, so projects can be compared side by side
- [x] **GPU raster shaders**: COG layers compute spectral indices (NDVI, NDWI, NBR, EVI, SAVI, NDSI, NDBI) and custom band math per tile on WebGPU or WebGL2, with a CPU fallback, on the MapLibre, Cesium, and ArcGIS engines; COGs now default to nearest-neighbor resampling
- [x] **Linked dashboards and binary GeoArrow rendering**: drag a range on a histogram or click a bar to cross-filter the other dashboard widgets on a layer, optionally limited to the map extent, while GeoArrow-backed layers draw through binary deck.gl layers with no GeoJSON in between
- [x] **Richer cartography and print layouts**: bivariate choropleths with a matrix legend, value-by-alpha, symbol stacks, and origin-destination flow arcs; one-click map recipes; break handles dragged on the graduated histogram; hover previews for color ramps and blend modes; and dynamic title and footer tokens plus snap guides in Print Layout. See [Print Layout](user-guide/print-layout.md)
- [x] **An Add Data Hub and live sources in the UI**: paste a URL and the hub recognizes 18+ kinds of geospatial sources and opens the right form prefilled; new Add Data dialogs add live streaming layers (WebSocket, SSE, MQTT, SensorThings) and cloud warehouse layers pushed down to BigQuery, Snowflake, Databricks, MotherDuck, and ClickHouse; WMTS is configured from GetCapabilities; and a pasted ArcGIS URL fills its token. See [Adding Data](user-guide/adding-data.md)
- [x] **Spatial AI and analytics**: **Explain this area** in the map's right-click menu briefs the AI Assistant on the features around a point, a Change Detection Workbench computes change statistics, class transitions, and change polygons, embedding analytics finds similar places and trains few-shot classifiers in the browser, and interactive SAM segments the live map view from clicks or a box. See [AI Assistant](user-guide/ai-assistant.md)
- [x] **An app publisher and collaboration presence**: the Share dialog publishes app parameters, dashboard widgets, and story chapters as an app, or exports a self-contained offline HTML viewer, and live sessions gain follow-the-presenter, cursor trails, and a summary of a peer's changes
- [x] **STAC multi-select and mosaics**: select several STAC results to add or download together, mosaic them into one layer, and load point clouds together. See [Data integrations](user-guide/data-integrations.md)
- [x] **A browser workspace cache**: datasets, tiles, remote PMTiles and COG DEM byte ranges, and SAM model weights persist in the Origin Private File System within a size budget, managed from Settings → Cloud storage; on the desktop a native `geolibre-s3` protocol streams signed byte ranges from private S3 buckets
- [x] **Smaller workflow upgrades**: Quick Analysis tool parameters can be customized, hover tooltips work alongside Identify popups, processing output layers show when they are unsaved, the Time Slider takes sub-hour steps and plugin-set ranges, and plugins can move layers beneath a given layer
- [x] **Python, MCP, and agents**: `geolibre convert` reads KML, `to_html(mode="maplibre")` writes the lightweight HTML page, `geolibre run` executes reactive layer derivations, every MCP tool declares its annotations, and a new agent skill digitizes features from imagery in the Geo Editor. See [Python](python.md) and [MCP server](mcp.md)
- [x] **Safer plugins and an F-Droid repository**: capability-sandboxed plugins run off the main thread in a Web Worker inside an opaque-origin iframe, and GeoLibre runs its own [F-Droid repository](downloads.md#f-droid-repository-no-google-account-needed) that picks up each release automatically

## v3.15: Flight planning with 3D aircraft, offline data packages, conflict-aware collaboration, and smarter search

- [x] **Plan and fly a flight**: Route Animation can fly a 3D drone, plane, helicopter, or custom model as the route marker, facing along the route, pitching on climbs, and banking into turns, and **Plan flight** turns map clicks into a great-circle route from A to B with stops, above-ground or fixed altitudes, take-off and landing ramps, and different heights by stretch. See [Map controls](user-guide/map-controls.md)
- [x] **Offline data packages**: **Project → Offline data package…** stores selected project layers (GeoJSON, OGC API Features, WFS, ArcGIS Feature Services, raster and vector tiles, image overlays) for a chosen area in the browser so the project opens without a network, and reports any layer it cannot package and why. See [Projects](user-guide/projects.md)
- [x] **Conflict-aware collaboration**: live sessions with op-level sync detect concurrent edits to the same feature, including offline and edit-versus-delete conflicts, keep both versions with their authors, and let you choose which one wins instead of silently overwriting (the snapshot fallback for older relays keeps last-write-wins). See [Collaboration](collaboration.md)
- [x] **Smarter search**: Unicode-aware fuzzy matching for layers, features, and the attribute table in any script, an optional **Current map area** filter on place search, Open Location Codes (Plus Codes) in place search and URL links, Mapricot as an optional geocoder, and an offline "none" geocoder for air-gapped deployments
- [x] **Terrain-aware analysis**: Quick Analysis takes a configurable DEM source (the 3D terrain, the global Terrarium dataset, or a DEM layer in the project), viewsheds record the terrain source, resolution, and tiles loaded, and the Sun tool shows whether terrain hides the Sun at a selected location
- [x] **Split view and overview map**: split-view panes get their own layer opacity and colors, a layer-sync lock, and mirror-primary actions on every engine, and a renderer-neutral overview map can mirror the main map's layers or show a chosen subset
- [x] **Richer annotations**: pin markers and placed images take your own SVG, PNG, JPEG, or GIF files (SVGs are sanitized), carry attached labels, and can be dragged and resized right on the map
- [x] **Recovery and resilience**: the desktop app offers to recover unsaved work after a crash, unfinished GPS track recordings survive a reload or crash, CRS transforms that are unavailable or only approximate raise a warning against a configurable accuracy threshold, and dynamic layers take validated refresh intervals
- [x] **Smaller workflow upgrades**: click a status bar readout to type in coordinates, zoom, bearing, or pitch; register local files, network paths, and URLs as Quick Data sources; Street View can follow the panorama on the map; Planet Open Data gains release search and map previews; browser builds can keep service credentials for the session only; and About shows third-party license texts offline
- [x] **Plugins, Python, and scripting**: plugins declare a plugin API version separate from the app version, deployment policy can disable built-in plugins with `plugins.disabledBuiltins`, a `focusLocation` scripting command frames search results with terrain-draped highlights, and the Python `add_wfs` infers the WFS version from the endpoint

## v3.16: Cinematic flight videos, animated winds, live Google Sheets, find similar features, and a faster start

- [x] **Cinematic flight videos**: Route Animation's **Follow** gains camera views (chase, bird's eye, left and right side, front, orbit, a sweep that shows both sides of a valley, and pilot), the built-in drone, plane, and helicopter are detailed new models, and **Save as MP4** takes a resolution up to 1080p and 24, 30, or 60 fps and encodes frame by frame where the browser supports it, so a slow computer still gives a smooth video. See [Map controls](user-guide/map-controls.md)
- [x] **Winds that move**: the Dynamical plugin draws forecast winds as arrows that follow the map view or, on MapLibre, as moving lines, both stepping with the time sliders. See [Dynamical](user-guide/web-services.md#dynamical)
- [x] **Google Sheets as a live layer**: paste the link of a sheet shared with "Anyone with the link" to map its rows, or open them as a table, and refresh by hand or on a timer to bring in later edits, with no account or API key. See [Google Sheets](user-guide/adding-data.md#google-sheets)
- [x] **Find similar features**: pick a feature and list the others in its layer most like it by their attributes, with the fields that make each one similar and a field-by-field comparison. See [Finding similar features](user-guide/attribute-table.md#finding-similar-features)
- [x] **Arrows sized by a value**: the Style panel's geometry generator draws an arrow per feature with its length, color, and direction set by the data, with a matching legend on the map and in print. See [Styling](user-guide/styling.md#arrows-sized-by-a-value)
- [x] **Richer popups**: a number field can show where the clicked feature ranks in its layer ("12th highest of 67"), and the popup designer now works on large layers held only as GeoArrow
- [x] **Atlas booklets**: the print layout exports an atlas as a PDF booklet, two pages to a side and ordered to print on both sides, fold, and staple. See [Booklet](user-guide/print-layout.md#booklet)
- [x] **Virtual point clouds**: open a `.vpc` file or URL, or select several COPC and EPT results in the STAC panel, as one tile set layer that opens tiles only as the map reaches them, and save a selection as a `.vpc`
- [x] **Easier sharing of rasters and buckets**: projects saved from the browser can embed local GeoTIFFs, up to 64 MiB in total, and an S3 connection takes a public URL base so layers from R2, MinIO, and other S3-compatible stores load for people without the connection. See [Projects](user-guide/projects.md) and [Cloud Storage](user-guide/cloud-storage.md#public-urls-for-sharing)
- [x] **More control when publishing to GeoLens**: choose which layers to publish, share the map with groups, add a description and tags, and review the server's warnings before each step of publishing (the map gets its own check, which can come after new datasets are uploaded). See [Publish a map to GeoLens](user-guide/web-services.md#publish-a-map-to-geolens)
- [x] **AI Assistant controls**: each AI profile gets a reasoning effort setting, and a warning appears when a local Ollama model's context window is too small for the prompt. See [AI Assistant](user-guide/ai-assistant.md#reasoning-effort)
- [x] **Faster start**: the alternate map engines, processing tools, assistant, print layout, and many dialogs load when they are first used, which cuts the code downloaded for the first view by more than a third
- [x] **Smaller workflow upgrades**: **Extract subset** picks which bands to take from a COG, and the Wayback plugin shows when historical imagery was acquired, not only when it was released
- [x] **For plugins and deployments**: a deployment can publish a read-only Layer Library of preconfigured layers, and plugins can record the map to video and set a layer's popup and capabilities. See [Deployment policy](deployment-policy.md) and the [Plugin API](plugin-api.md)

## v3.17: Small multiples, and STAC searches you can take away as a script (current)

- [x] **Small multiples**: split a layer into up to 12 small maps beside the main one, one for each category, year, month, or day of a field, all in the layer's own colors and moving together, so values that hide one another on a single map can be compared side by side. The maps are saved with the project as ordinary split view panes. See [Small multiples](user-guide/styling.md#small-multiples)
- [x] **STAC searches as scripts**: save the search behind your results as a Python script, a Jupyter notebook, an R or Rust program, or a bash script that makes the same request without GeoLibre, and that never carries a password, token, or key it recognizes. See [STAC Catalogs](user-guide/web-services.md#stac-catalogs)

## Plugin marketplace and registry (design)

This captures the design for the `v1.0` "Plugin marketplace / registry" item. It
builds on the existing external-plugin foundation, the `plugin.json` manifest
contract, HTTPS manifest-URL loading, the desktop app data `plugins/` scan, and
the bundled `public/plugins/` drop-in mechanism, and it relates to the "External
plugin package distribution workflow" item.

### Goal

Let users discover, install, update, and remove trusted external plugins from a
curated registry without hand-entering manifest URLs, on both the desktop and
web builds, while keeping the existing trust model in which plugins are trusted
code.

### Registry

- A curated, versioned index published as static JSON (for example
  `registry.json` hosted on `geolibre.app`, or generated from a GitHub
  repository of submissions). No live backend is required for the MVP.
- Each entry carries `id`, `name`, `version`, `description`, `author`,
  `homepage`, `manifestUrl`, `categories`, `minGeoLibreVersion`, and optional
  `screenshots`.
- The index is fetched over HTTPS and cached; entries point at the same
  `plugin.json` manifests the existing loader already understands.

### Browse and install UI

- A standalone Manage Plugins dialog (Settings menu > Manage Plugins), modeled
  on QGIS, has All / Installed / Not installed / Upgradeable / Settings sections.
  The four browse sections list registry entries with search and per-entry
  install, installed, and update states; the Settings section manages plugin
  sources.
- Install reuses the current external-plugin loader: it resolves the entry's
  `manifestUrl`, validates it, and registers the plugin.
  - Desktop: download the bundle into the app data `plugins/<id>/` directory so
    it persists and loads on startup through the existing scan.
  - Web: record the entry's `manifestUrl` in desktop settings (and, for shared
    projects, in the project `plugins.manifestUrls`) so it loads on next open.
- Remove drops the recorded manifest URL and unregisters the plugin at runtime
  (tearing down any active control), so the change takes effect without a
  restart. (The MVP records manifest URLs rather than downloading bundles; the
  desktop bundle-download path above is a later enhancement.)

### Updates and versioning

- Compare the installed `version` against the registry entry, surface an update
  available state, and offer a one-click update that re-fetches the bundle.
- Honor `minGeoLibreVersion` so incompatible plugins are flagged, not installed.

### Trust and security

- The registry is an allowlist; only curated entries are offered for install.
- HTTPS-only manifests (the existing `isAllowedPluginManifestUrl` rule).
- Explicit user consent on install, because plugin entries execute as trusted
  code (the desktop CSP permits `blob:` script execution by design).
- The curated registry and explicit install consent are the primary controls.

### Relationship to bundled plugins

- Bundled `public/plugins/<id>/` drop-ins remain the zero-config way to ship
  first-party or private plugins inside a build. The marketplace covers
  discoverable, user-installed third-party plugins; the two are complementary
  and share the same `plugin.json` contract and loader.

### Phasing

1. Curated static registry plus browse and install through manifest URLs
   (reuses the current loader; records the manifest URL in settings). **Done.**
2. Version checks, update and removal flows.
3. Submission workflow for third-party authors.

### Implementation (phase 1)

The MVP ships in the desktop app and, because the same frontend serves the web
build, works in both:

- `apps/geolibre-desktop/src/lib/plugin-registry.ts` fetches and normalizes a
  registry (`{ "plugins": [...] }`), resolving each entry's `manifestUrl`
  against the registry location. The registry URL is
  `VITE_GEOLIBRE_PLUGIN_REGISTRY_URL` or, by default, the hosted registry at
  `https://plugins.geolibre.app/plugin-registry.json`.
- `apps/geolibre-desktop/src/components/layout/ManagePluginsDialog.tsx` is a
  standalone dialog (Settings menu > Manage Plugins) with All / Installed / Not
  installed / Upgradeable / Settings sections: search, install, a confirm step
  before uninstall, an Update action when a newer version is published,
  `minGeoLibreVersion` compatibility checks, and inline error handling. The
  Settings section manages additional local directories and manual manifest
  URLs. All actions apply immediately (live).
- Installing records the entry's manifest URL in the plugin manifest URL list,
  so the existing external-plugin loader fetches and registers it. No new trust
  path is introduced. Uninstalling (after confirmation) unregisters the plugin
  at runtime — tearing down any active map control — so the Plugins menu updates
  without a reload. Update re-fetches the manifest URL and re-registers the
  published version in place, fetching the new version before tearing down the
  old one so a failed update leaves the installed plugin intact.
- The registry and plugin bundles live in the
  [opengeos/geolibre-plugins](https://github.com/opengeos/geolibre-plugins) repo,
  published to GitHub Pages at `plugins.geolibre.app`; it ships a `sample/`
  template and maintainers add curated entries there.
