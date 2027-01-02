# `geolibre` Python API

```bash
pip install geolibre              # or: conda install -c conda-forge geolibre
pip install "geolibre[all]"       # + GeoPandas/Shapely, for GeoDataFrames and
                                  #   local Shapefile/GPKG/KML/GeoParquet reads
```

`geolibre.Map` is a [leafmap](https://leafmap.org)-style API over the same
project format the MCP server writes. Two ways to use it:

- **In a notebook** — the full GeoLibre app renders in the cell as an
  [anywidget](https://anywidget.dev), and state syncs both ways: layers you add
  from Python appear in the UI, and pans, zooms, and edits you make in the UI
  read back into Python.
- **Headless, in a plain script** — construct a `Map`, build it up, and call
  `save_project()` / `to_html()`. No kernel, no browser, no display needed. This
  is the fallback when the MCP server isn't installed, and the right tool when
  you need a loop, a `for` over a directory, or data from pandas/GeoPandas.

## Headless generation

```python
from geolibre import Map

m = Map(center=(-100, 40), zoom=4, basemap="positron")
m.add_geojson("https://example.com/counties.geojson", name="Counties")
m.save_project("counties.geolibre.json")   # a project the app opens
m.to_html("counties.html", title="Counties")  # a page anyone opens
```

`save_project()`, `to_project()`, and `to_html()` **strip credentials by default**
(including map style/terrain URL parameters) and drop inline GeoJSON from layers
marked `capabilities.export: false`. Pass `keep_credentials=True` to
`save_project()` or `to_project()` only for a trusted local file you are not
sharing.

## Adding data

```python
m.add_geojson(data, name="GeoJSON", **style)          # URL, path, or a dict
m.add_sql_query_layer(data, sql, name="SQL query", **style)  # result snapshot; SQL runs on app Refresh
m.add_zarr(url, variable, icechunk_branch="main", selector={"time": {"selected": 0, "type": "index"}})  # public HTTP(S) Icechunk; omit branch for plain Zarr
m.add_gdf(gdf, name="GeoDataFrame", column=None)      # GeoPandas
m.add_data(data, column=None, name="Data")            # dispatches on the format
m.add_vector(data, name="Vector", render_mode="geojson", data_format=None)
m.add_shp(data, name="Shapefile")
m.add_gpkg(data, name="GeoPackage", layer=None)
m.add_kml(data, name="KML")
m.add_geoparquet(data, name="GeoParquet")
m.add_flatgeobuf(data, name="FlatGeobuf")
m.add_csv(data, x="longitude", y="latitude", name="CSV")
m.add_cog(url, name="COG", bands=None, colormap=None, rescale=None)
m.add_raster(source, name="Raster", bands=None, colormap=None, rescale=None,
             array_args=None)                         # same, plus xarray DataArray/Dataset
             # `url=` still works as a deprecated keyword alias of `source`
m.add_tile_layer(url, name, tile_size=256, attribution=None)
m.add_ee_layer(ee_object, vis_params=None, name="Earth Engine", shown=True,
               opacity=1.0)
m.add_planetary_computer(collection, item=None, name=None, datetime=None,
                         bbox=None, preset=None, assets=None, expression=None,
                         rescale=None, colormap=None, max_cloud_cover=None,
                         visible=True, opacity=1.0)   # Sentinel-2, Landsat, NAIP, DEMs
m.add_pmtiles(url, name, tile_type="vector", source_layers=None)
m.add_vector_tiles(url, name, source_layers=None)
m.add_wms(endpoint, layers, name, version="1.1.1", crs=None, bounds=None)
# crs: EPSG:3857 by default; for a server without it, EPSG:4326/4258/6706,
# CRS:84 with version="1.3.0", or a projected EPSG:<code> such as EPSG:25832;
# drawn only by the desktop app (blank on the web)
m.add_wmts(endpoint, name, bounds=None)
m.add_wfs(endpoint, type_name, max_features=1000)
m.add_arcgis_layer(url, name="ArcGIS Layer", service="map", tiled=False)
# tiled=True validates a public Web Mercator image cache; sublayers and rendering rules need tiled=False
# Public metadata reads: 2 MiB limit, 30-second socket inactivity timeout; elapsed time is checked between reads; raw LERC caches are refused.
m.add_arcgis_vector_tile_layer(url, name=None)    # VectorTileServer with its own style, read once and stored
m.add_lidar(url, name=None)                          # LAS/LAZ/COPC/EPT point cloud by URL
m.add_icesat2(path, bbox=None, fields=None)          # ICESat-2 ATL06/ATL08 footprints (geolibre[spaceborne])
m.add_gedi(path, bbox=None, fields=None)             # GEDI L2A/L2B/L4A shots (geolibre[spaceborne])
m.point_cloud_annotations()                           # labels, instances, classes + 3D boxes saved by the annotator
m.set_point_cloud_classes([{"code": 64, "name": "Car", "color": "#e11d48"}])  # custom classes
m.prelabel_point_cloud(url, "local.copc.laz", tool="ground")  # Whitebox pre-labels -> project labels
m.write_labeled_point_cloud(url, "local.copc.laz", "labeled.laz")  # full file with labels applied
m.add_3d_tiles(url, name, altitude_offset=0)          # tileset.json or .../SceneServer/layers/<n>; or ion_asset_id=96188 (3D globe only)
m.add_cesium_ion(asset_id, name, kind="3d-tiles")     # kind="imagery" for an imagery asset
m.add_czml(url, name)                                  # or data=[...packets] (3D globe only)
m.add_video(...)
```

Every `add_*` returns the new layer's **id** and accepts style keyword
arguments inline (`m.add_geojson(url, name="Roads", strokeColor="#ef4444",
strokeWidth=3)`).

`add_planetary_computer` adds Microsoft Planetary Computer imagery by
collection id, with no credentials and no network access while authoring. With
`item` it draws one STAC item; without it, a mosaic of every item matching
`datetime` (`"2024-06-01/2024-08-31"` or a `(start, end)` pair) and
`max_cloud_cover`. Pick a `preset` (`"true-color"`, `"false-color"`, `"ndvi"`,
...; see `add_planetary_computer_layer` in [mcp-tools.md](mcp-tools.md)) or
give `assets` / `expression` with `rescale=(min, max)` and `colormap`. The app's
Planetary Computer panel builds the layer when the project opens (MapLibre
renderer only) and can restyle it.

`add_ee_layer` accepts an authenticated Earth Engine Image, ImageCollection,
FeatureCollection, Feature, or Geometry. Initialize the Earth Engine Python API
before calling it; ImageCollections are mosaicked and vector objects are styled
into raster tiles — for a FeatureCollection/Feature/Geometry, `vis_params` takes
`ee.FeatureCollection.style()` keys (`color`, `fillColor`, `width`, `pointSize`,
`pointShape`, `lineType`, `styleProperty`, `neighborhood`), not image keys like
`min`/`max`/`palette`. The stored tile URL is tied to an Earth Engine map id
that expires, so a project loaded later may need the Earth Engine layer
regenerated. The result is a plain raster tile layer, not one of the live
layers the app's own Earth Engine panel manages.

### Symbology without precomputing

```python
m.add_choropleth(data, column="pop", class_count=5, colormap="blues",
                 scheme="quantile")
m.add_marker(-122.4, 37.8, properties={"name": "San Francisco"})
m.add_markers(points)
m.add_circle_markers(points)
m.add_marker_cluster(points, cluster_radius=50, cluster_max_zoom=14)
m.add_heatmap(points, radius=35, intensity=1, color_ramp="turbo", weight_field="value")
m.add_polyline(...)
```

Marker symbology is named arguments on `add_marker`/`add_markers`: `color`,
`opacity`, `radius`, `stroke_color`, `stroke_width` for the default circle, and
`shape` (`circle`, `square`, `triangle`, `diamond`, `star`, `cross`, `pin`,
`custom`), `size`, `icon` (SVG markup) to switch to a marker sprite. A sprite is
sized by `size`, its `color` must be a hex color, and it draws its own white
halo — so the circle-only arguments (`opacity`, `radius`, `stroke_color`,
`stroke_width`) are rejected rather than silently ignored. A raw style key
passed alongside a named argument wins.

### Popups and tooltips

Every `add_*` that takes style overrides accepts `popup=` and `tooltip=`
(`add_ee_layer` does not). To change a layer's popup after it was added, use
`m.set_popup(...)` / `m.set_tooltip(...)` / `m.clear_popup(...)`. Without a config a
layer shows its name plus every visible property on click, and no hover tip.
Click popups open only while Identify is armed: `m.set_identify()` arms it on
every visible layer, `m.set_identify("Sites")` on one, `m.set_identify(["Sites",
"Roads"])` on only those, `m.set_identify(None)` turns it off. Hover tips pause
while it is armed. `m.show_control("bookmark")`,
`m.show_control("search")` and `m.hide_control("globe")` toggle panels and map
controls; `m.show_control("measure", collapsed=True, distance_unit="feet",
area_unit="acres")` shows Measure as just its ruler button (tool idle) in US
units, and `collapsed=True` does the same for `"minimap"`.
`m.set_projection("mercator")` draws a flat map instead of a globe.
`m.set_overview_map(position="top-right", layers=["boundaries"])` shows a small
locator map in a corner.
`save_project`, `to_project` and `to_html` keep the Identify and control choices
(the project's `interaction` block).

```python
m.add_markers(
    points,
    popup=[
        {"field": "name", "label": "Site"},
        {"field": "photo", "kind": "image"},          # http(s) URL → thumbnail
        {"field": "url", "kind": "link", "link_label": "Details"},
        {"field": "pop", "kind": "number", "thousands": True, "suffix": " people"},
    ],
    tooltip="name",                                    # hover tip
)
m.set_popup(layer, ["name"], title="name", body_expression='["get", "blurb"]')
m.set_popup(layer, click=False)                        # no popup on click
```

A field `kind` is `auto`, `text`, `number`, `date`, `link`, or `image`. On a
`number` field, `"rank": "highest"` (or `"lowest"`) makes the click popup say
where the feature stands among the layer's features, such as "12th highest of
67"; it needs a layer that holds its features (`add_geojson`, `add_markers`),
not a tile layer or one that loads only the features in view
(`add_arcgis_layer`).

Raw HTML in a property is **not** rendered as markup, and neither is Markdown
(an untrusted GeoJSON must not be able to inject it); use
`kind="image"`/`"link"` for pictures and links, or `body_expression` for
composed text.

`popup_max_width=` (288-1200) and `popup_image_height=` (40-1200), both in CSS
pixels, size the click popup and the pictures inside it. They work as top-level
arguments on any `add_*`, as `max_width`/`image_height` inside a `popup=`
mapping, and as arguments to `set_popup`. A thumbnail keeps its aspect ratio,
so raise the width alongside the height for a landscape photo:

```python
m.add_markers(points, popup=["name", "photo"], popup_max_width=640, popup_image_height=420)
m.set_popup(layer, max_width=640, image_height=420, merge=True)
```

The tooltip and the click popup share one field list, and the click popup only
falls back to "all properties" while that list is empty — so `tooltip="name"`
on its own narrows the click popup to `name`. Pass `popup=` with the fields you
want on click whenever you pass `tooltip=`.

### Layer metadata

`m.set_layer_metadata(layer, ...)` records the catalog description the app's
Metadata dialog shows, exports as a STAC Item, and writes into GeoParquet
exports. Emails, ISO 8601 dates and link URLs are validated; `merge=True` keeps
fields you do not pass, and `m.clear_layer_metadata(layer)` drops the block.

```python
m.set_layer_metadata(
    "Rivers",
    title="Rivers of Tennessee",
    abstract="Major rivers digitized from 1:24k topographic maps.",
    keywords=["hydrology", "rivers"],
    license="CC-BY-4.0",
    contact={"name": "Ada", "email": "ada@example.org", "organization": "TN GIS"},
    temporal_extent=("2019-01-01", "2019-12-31"),
    links=[{"href": "https://example.org/rivers", "rel": "about"}],
)
```

### In-memory xarray rasters

`add_raster` also accepts an `xarray.DataArray` or `xarray.Dataset`, which needs
`pip install "geolibre[raster]"` (xarray + rioxarray + rasterio + rio-tiler). The kernel
writes it to a temporary GeoTIFF — Cloud-Optimized by default. Locally the app
range-reads that COG directly. In Colab, whose proxy does not preserve COG byte
ranges, rio-tiler renders ordinary PNG XYZ tiles in the kernel instead.

```python
m.add_raster(data_array, name="Temperature", colormap="viridis")
m.add_raster(dataset, name="Temperature",
             array_args={"variable": "temperature", "isel": {"time": 0}})
```

`array_args` is used only for xarray input (passing it with a URL or path warns
and is ignored). It takes:

| Key | Meaning |
| --- | --- |
| `variable` | Pick one variable out of a `Dataset` (otherwise every variable becomes a band). |
| `isel` | Mapping of dimension name → index, applied with `.isel()` to drop extra dimensions (time, depth). |
| `x_dim` / `y_dim` | Spatial dimension names, when they are not `x`/`y`, `lon`/`lat`, or `longitude`/`latitude`. |
| `crs` | CRS to write, e.g. `"EPSG:3857"`. |
| `nodata` | Nodata value to write. |

Anything else in `array_args` is forwarded to `rio.to_raster` (`compress`, and
so on). `driver` only *defaults* to `"COG"`, so passing
`array_args={"driver": "GTiff"}` really does write a plain GeoTIFF instead.

Only `lon`/`lat` and `longitude`/`latitude` dimensions imply EPSG:4326. Any
other object must already carry a CRS (`.rio.write_crs(...)`) or be given
`array_args={"crs": ...}` — otherwise `add_raster` raises. It also raises when
the x/y dimensions cannot be identified, when `variable` names something the
Dataset does not have, and when a `Dataset` has no data variables.

The temporary GeoTIFF is removed by `m.close()`, and, if that is never called,
when the `Map` is garbage collected or the interpreter exits normally; a killed
kernel leaves the file in the system temp directory. Because the file is
session-scoped, **a project saved with an xarray layer will not reopen it
later** — write the raster to a hosted COG and pass its URL for anything
durable.

### Local files vs. hosted URLs

`add_raster` / `add_cog` accept a **local** GeoTIFF path on the kernel host: the
bundled localhost server serves it so the app can read it. This works directly
in local Jupyter and VS Code. Colab uses kernel-rendered PNG XYZ tiles instead
of browser COG reads. JupyterHub can route the COG through the kernel port
when `jupyter-server-proxy` is available. A deployment that can only
serve the static app extension cannot expose kernel files, so use a hosted URL.
The served URL is session-scoped, so a saved project or exported HTML will not
restore a local raster later. **For anything durable or shareable, use a hosted
URL.**

## Camera, basemap, layers

```python
m.set_center(-122.4, 37.8, zoom=11)
m.set_zoom(9); m.set_bearing(30); m.set_pitch(45)
m.fit_project_bounds([west, south, east, north])
m.set_basemap("dark")            # liberty | bright | positron | dark | fiord
m.add_basemap("dark")            # same, kept for leafmap familiarity

m.layers                          # Layer objects, in draw order
m.layer_names
m.get_layer(id_or_name); m.find_layer(name)
m.set_layer_visibility(layer, False); m.set_layer_opacity(layer, 0.5)
m.rename_layer(layer, "New name"); m.move_layer(layer, index)
m.duplicate_layer(layer); m.remove_layer(layer); m.clear_layers()
m.layer_properties(layer); m.column_values(layer, "column")
m.describe()
```

A `Layer` object mirrors the same operations as attributes:
`layer.name`, `layer.visible`, `layer.opacity`, `layer.style`,
`layer.set_style(...)`, `layer.popup`, `layer.set_popup(...)`,
`layer.set_tooltip(...)`, `layer.clear_popup()`, `layer.get_features()`,
`layer.zoom_to()`, `layer.move(i)`, `layer.duplicate()`, `layer.remove()`.

## Map controls

```python
m.set_map_legend("Population", position="bottom-right")  # built from layer styles
m.add_legend(title="Land cover", builtin="nlcd")
m.add_legend(title="Population", legend_dict={"Low": "#eff6ff", "High": "#1e3a8a"})
m.add_colorbar(colormap="terrain", vmin=0, vmax=3000, label="Elevation", units="m")
m.split_map(left_layers=["Before"], right_layers=["After"], orientation="vertical")
```

## Labels, filters, plugin state, story maps

These write the project, so they work headless too:

```python
m.set_labels("Cities", "name", size=14, halo_width=2, anchor="top")
m.set_layer_filter("Cities", [">=", ["get", "pop"], 100000])   # None clears
m.add_quick_filter("Cities", "state", "categorical", values=["TN"])
m.set_layer_derivation("Buffers", "vector-tool", tool_id="buffer",
                       parameters={"layer": "Cities", "distance": 5})
m.classify_bivariate_layer("Counties", "income", "edu", grid_size=3)
m.set_floor_picker("Rooms", "level", "0", mode="below")  # on-map floor picker
m.set_plugin_state("maplibre-gl-graticule", {...})  # a plugin's own saved state

m.set_story_map(title="A tour", theme="light", start_slide="global")
m.set_center(-84, 36, zoom=5)
m.add_story_chapter("Overview", description="...")   # captures the saved view
m.add_story_chapter("Downtown", center=(-83.92, 35.96), zoom=14,
                    on_enter=[{"layer": "Cities", "opacity": 1}])
m.move_story_chapter("Downtown", 0); m.remove_story_chapter("Overview")
```

`set_plugin_state` accepts the built-in ids in
`geolibre.project.PLUGIN_STATE_IDS` (`allow_unknown=True` for an external
plugin); the blob's shape is the plugin's own.

`m.add_bookmark(name, center=, zoom=, pitch=, bearing=, folder=,
visible_layers=)` saves a view to the Bookmarks panel (camera values left out
come from the saved view; `folder` is an id or name, a new name creates it;
`visible_layers` takes ids, names, or handles). `m.remove_bookmark(ref)` drops
one by id, name, or 0-based index. Bookmarks are saved in the project.

## Live interaction (notebook only)

These need a running widget, so they are unavailable headless:

```python
m.fly_to(lng, lat, zoom=12)
m.fit_bounds(bounds)
m.zoom_to_layer(layer)
m.get_view(); m.get_center(); m.get_bounds()
m.identify(lng, lat)
m.get_features(layer)
m.get_selected_features(); m.get_drawn_features(); m.user_rois
m.on_click(fn); m.on_selection_change(fn); m.on_layer_change(fn)
m.to_image()                                    # a PNG of the rendered map
m.to_html("light.html", mode="maplibre")        # a lightweight page, without the app
m.list_algorithms(); m.run_algorithm(...)       # client-side processing
m.list_whitebox_tools(); m.run_whitebox_tool(...)
m.run_model_builder(...)
```

## Round-tripping

```python
project = m.to_project()          # a detached dict, credentials stripped
m.load_project("existing.geolibre.json")   # dict, JSON string, or a path
```

`load_project` validates the required top-level keys (`version`, `name`,
`mapView`) and raises `ValueError` rather than failing silently, so it doubles
as a validator for a project you wrote by hand.

## Also available

- **R**: an equivalent R package — <https://geolibre.app/r/>.
- **MCP**: `geolibre.authoring` is the widget-free module both `Map` and the MCP
  tools delegate to. Import it directly if you want project operations without
  constructing a `Map`.

## Cesium and mixed pane layouts

```python
m = Map(renderer="cesium", center=(-100, 40), zoom=4)
m.set_map_layout(1, 2, view_kinds=["cesium", "maplibre"], sync_view=True)
pane_id = m.project["secondaryMapViews"][0]["id"]
m.set_renderer("cesium", pane_id=pane_id)
assert m.get_renderer() == "cesium"
```

Renderer choices are `"maplibre"`, `"cesium"`, `"mapbox"` and `"arcgis"` (Mapbox needs a
Mapbox access token in the app's Settings; see `docs/mapbox-renderer.md`. ArcGIS
loads the ArcGIS Maps SDK for JavaScript from Esri's CDN and takes an optional
ArcGIS API key for Esri basemap styles; see `docs/arcgis-renderer.md`). Omitting `pane_id` targets the
primary map. Grid dimensions are 1–4; `view_kinds` contains one renderer per
pane, primary first. Existing pane IDs, cameras, and visibility overrides survive
layout resizing. Save the project normally to preserve `primaryRenderer` and
each secondary pane's `viewKind`. `DashMap(renderer="cesium")` selects the same
initial renderer; Dash callbacks can update these fields through `project`.

## Dash component (`DashMap`)

`from geolibre import DashMap` embeds GeoLibre in Plotly Dash layouts with
parity for map chrome toggles (`toolbar`, `layer_panel`, `style_panel`,
`status_bar`, plus `GEOLIBRE_*` environment defaults) and live read-only
callback event inputs (`clickData`, `selectionData`, and `viewData`, updated
when the map camera settles with `center`, `zoom`, `bearing`, `pitch`, and
`bounds`).

```python
from geolibre import DashMap

dm = DashMap(
    center=(-119.0, 39.8),
    zoom=12,
    basemap="dark",
    layout="embed",
    theme="dark",
    toolbar=False,
    layer_panel=True,
    style_panel=False,
    status_bar=False,
)
```

## Headless CLI

The `geolibre` command runs CI/CD map pipelines without a browser:

```bash
geolibre validate project.geolibre.json --strict
geolibre run project.geolibre.json -o output.geolibre.json --param min_score=80
geolibre render project.geolibre.json -o map.png --width 1200 --height 800
geolibre export-html project.geolibre.json -o map.html --title "Demo" --theme dark --no-toolbar
geolibre convert data.csv data.geojson --lon-field lng --lat-field lat
geolibre diff before.geolibre.json after.geolibre.json --image-before before.png \
  --image-after after.png --tolerance 0.01 --channel-threshold 2 --json
```

`geolibre run` executes both linear `steps` pipelines and directed
`ProcessingModelGraph` DAGs (`nodes` and `edges`, including branching and
diamond topologies) in topological order with `$param:<name>` binding
substitution, cycle detection, and multi-output layer materialization.
