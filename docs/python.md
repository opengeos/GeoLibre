# Python package (Jupyter)

[![image](https://img.shields.io/pypi/v/geolibre.svg)](https://pypi.python.org/pypi/geolibre)
[![image](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/opengeos/GeoLibre/blob/main/python/examples/getting-started.ipynb)
[![image](https://img.shields.io/conda/vn/conda-forge/geolibre.svg)](https://anaconda.org/conda-forge/geolibre)
[![Conda Recipe](https://img.shields.io/badge/recipe-geolibre-green.svg)](https://github.com/conda-forge/geolibre-feedstock)

GeoLibre ships a Python package, **`geolibre`**, that embeds the full GeoLibre
app inside a Jupyter notebook cell as an [anywidget](https://anywidget.dev),
with a [leafmap](https://leafmap.org)-style API.

The widget loads the complete GeoLibre app (menus, panels, processing tools) in
an iframe. State syncs both ways through a single `.geolibre.json` project, so
data you add from Python appears in the UI, and edits you make in the UI
(panning, zooming, adding layers) are readable back from Python.

The [Python API Reference](python-api/index.md) documents the package's main
modules, generated from their docstrings. The MCP server is covered separately
in [MCP Server](mcp.md).

## Install

```bash
pip install geolibre
```

Or with conda from [conda-forge](https://anaconda.org/conda-forge/geolibre):

```bash
conda install -c conda-forge geolibre
```

Optional extras provide GeoPandas/Shapely support for GeoDataFrames and local
vector files, plus xarray/rioxarray/rasterio/rio-tiler support for in-memory rasters:

```bash
pip install "geolibre[all]"      # both
pip install "geolibre[vector]"   # GeoPandas/Shapely only
pip install "geolibre[raster]"   # xarray/rioxarray/rasterio/rio-tiler only
```

`[all]` is the union of the two, so it now installs rasterio (and GDAL with it);
use `[vector]` to keep an existing vector-only environment as light as before.

`add_icesat2` / `add_gedi` read ICESat-2 and GEDI HDF5 granules with h5py:

```bash
pip install "geolibre[spaceborne]"   # h5py + NumPy
```

The optional `[all]` extra is pip-only. If you installed via conda, add it with
`pip install "geolibre[all]"` inside the same environment.

To embed the map in a [Dash](https://dash.plotly.com/) app, install the `dash`
extra and use `from geolibre import DashMap`:

```bash
pip install "geolibre[dash]"
```

## Quickstart

```python
from geolibre import Map

m = Map(center=(-100, 40), zoom=4)
m.add_geojson("https://example.com/data.geojson", name="Data")
m
```

The full GeoLibre UI renders in the cell. Add more data and drive the view:

```python
m.add_tile_layer(
    "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    name="OpenStreetMap",
    attribution="(c) OpenStreetMap contributors",
)
m.add_cog("https://example.com/dem.tif", name="DEM", colormap="terrain")
m.add_basemap("dark")
m.set_center(-120, 47, zoom=8)
```

Google Earth Engine layers are optional and need `pip install earthengine-api`
plus credentials (`ee.Authenticate()` once, then a Google Cloud project):

```python
import ee

ee.Authenticate()  # once per machine
ee.Initialize(project="your-google-cloud-project")
m.add_ee_layer(ee.Image("USGS/SRTMGL1_003"), {"min": 0, "max": 3000}, name="SRTM")
```

`add_ee_layer` evaluates the Earth Engine object in the kernel and adds the
resulting tile URL as a raster layer (ImageCollections are mosaicked, vector
objects are styled into raster tiles — for those, `vis_params` takes
`ee.FeatureCollection.style()` keys such as `color`, `fillColor`, `width`, and
`pointSize`, not image keys). That URL is tied to an Earth Engine map id that
expires, so a saved project may need the Earth Engine layer regenerated when it
is reopened. The result is a plain raster tile layer, not one of the live layers
the app's own Earth Engine panel manages.

`add_raster` / `add_cog` also accept a **local** GeoTIFF path on the kernel host:
the file is served by the bundled localhost server so the app can read it. This
works directly in local Jupyter and VS Code. In Google Colab, where the kernel
proxy does not preserve the byte-range semantics required by browser COG
rendering, GeoLibre renders local rasters as PNG XYZ tiles in the kernel instead.
JupyterHub can route the COG through the kernel port when
`jupyter-server-proxy` is available. A static-server-extension-only deployment
cannot expose kernel files, so pass a hosted URL there. The served URL is
session-scoped, so a project saved with a local raster will not restore it when
reopened later — pass a hosted URL for durable projects.

Install `geolibre[raster]` to visualize an in-memory xarray object. Spatial
dimensions named `lon`/`lat` or `longitude`/`latitude` default to EPSG:4326;
otherwise provide CRS and dimension names explicitly. Dataset variables become
bands unless one is selected:

```python
m.add_raster(data_array, name="Temperature", colormap="viridis")
m.add_raster(
    dataset,
    name="Temperature",
    array_args={"variable": "temperature", "isel": {"time": 0}},
)
```

The temporary Cloud-Optimized GeoTIFF backing an xarray layer is removed when the widget is
closed, so xarray layers have the same session-only limitation as local files.
Locally the browser reads that COG directly; in Colab rio-tiler renders it into
ordinary PNG XYZ tiles to avoid Colab's incompatible byte-range proxy behavior.
Call `m.close()` when you are done to remove it promptly; otherwise it is removed
when the `Map` is garbage collected or when the kernel exits normally. A kernel
that is killed outright leaves the file behind in the system temp directory.

Add markers and data-driven symbology without precomputing styles:

```python
m.add_marker(-122.4, 37.8, properties={"name": "San Francisco"})
m.add_marker_cluster([(-122.4, 37.8), (-122.3, 37.9), (-122.5, 37.7)])
m.add_heatmap([(-122.4, 37.8), (-122.3, 37.9)], radius=35)
m.add_csv("cities.csv", x="longitude", y="latitude", name="Cities")
m.add_choropleth(
    "https://example.com/counties.geojson",
    column="population",
    colormap="blues",
    scheme="quantile",
)
```

Add a legend, a colorbar, and a swipe (split-map) comparison:

```python
# The app's legend panel (Controls > Legend), built from each layer's style.
m.set_map_legend("Population", position="bottom-right")

# A built-in land-cover legend, or your own {label: color} dict.
m.add_legend(builtin="nlcd")
m.add_legend(legend_dict={"Water": "#0000ff", "Land": "#00ff00"})

# A colorbar for a continuous raster.
m.add_colorbar(colormap="terrain", vmin=0, vmax=4000, label="Elevation", units="m")

# Compare two layers (or a layer against the basemap) with a swipe slider.
before = m.add_cog("https://example.com/before.tif", name="Before")
after = m.add_cog("https://example.com/after.tif", name="After")
m.split_map(before, after)
```

## Two-way sync

Because the project syncs both ways, you can pan or zoom the map in the UI and
then read the live state back from Python:

```python
proj = m.to_project()
proj["mapView"]["center"]              # reflects the live UI view
[layer["name"] for layer in proj["layers"]]
```

Save and reload projects, fully interchangeable with the desktop and web apps:

```python
m.save_project("my-map.geolibre.json")

m2 = Map()
m2.load_project("my-map.geolibre.json")
m2
```

`to_project()`, `save_project()`, and `to_html()` redact credentials (API keys,
tokens, authenticated request headers, secret environment variables not marked
`"secret": false`, geocoder keys, and credential URL parameters across layers,
basemaps, `mapboxStyleUrl`, and `terrainSource`) and strip inline GeoJSON from
layers marked `capabilities.export: false`, so anything you serialize, commit,
or share is safe by default. Pass `keep_credentials=True` to `to_project()` or
`save_project()` for a trusted local file that must keep working without
re-entering them:

```python
m.save_project("private.geolibre.json", keep_credentials=True)
```

The `project` trait itself is unredacted, so live two-way sync with the widget
keeps authenticated layers rendering.

## Map options

```python
Map(
    center=(-100, 40),   # [lng, lat]
    zoom=4,
    basemap="dark",      # a basemap name or a MapLibre style URL
    height="800px",
    app_layout="embed",  # "embed" (compact UI), "full" (desktop UI), or "maponly"
    theme="light",       # "light" or "dark"
    toolbar=True,        # top toolbar and its menus
    layer_panel=True,    # Layers panel
    style_panel=True,    # Style (symbology) panel
    status_bar=True,     # bottom status bar
)
```

### Show or hide parts of the UI

`toolbar`, `layer_panel`, `style_panel`, and `status_bar` each take `True` (show),
`False` (hide), or `None` (the default: keep the layout's default and the
viewer's saved settings). For example, a map with menus but no side panels:

```python
m = Map(layer_panel=False, style_panel=False)
```

They are also traits, so changing one on a displayed map reloads the app with
the new chrome and replays the project into it:

```python
m.toolbar = False
```

A reload starts the app fresh, so change these between interactions rather than
mid-edit: a UI edit from the last moment before the change may not have synced
back to Python yet, and a `get_*` query still waiting on the old app times out.

`app_layout="maponly"` hides all chrome no matter what these say. Exports from
`to_html()` carry the same settings.

Each option, plus `app_layout`, `theme`, and `renderer`, falls back to an environment
variable when it is not passed, so a deployment can set the look of every map
without changing notebook code. An explicit argument always wins.

| Argument      | Environment variable   | Values                                                          |
| ------------- | ---------------------- | --------------------------------------------------------------- |
| `toolbar`     | `GEOLIBRE_TOOLBAR`     | `true`/`false`, `1`/`0`, `on`/`off`, `yes`/`no`, `show`/`hide` |
| `layer_panel` | `GEOLIBRE_LAYER_PANEL` | as above                                                        |
| `style_panel` | `GEOLIBRE_STYLE_PANEL` | as above                                                        |
| `status_bar`  | `GEOLIBRE_STATUS_BAR`  | as above                                                        |
| `app_layout`  | `GEOLIBRE_APP_LAYOUT`  | `embed`, `full`, or `maponly`                                   |
| `theme`       | `GEOLIBRE_THEME`       | `light` or `dark`                                               |
| `renderer`    | `GEOLIBRE_RENDERER`    | `maplibre`, `cesium`, `mapbox`, or `arcgis`                     |

```bash
export GEOLIBRE_LAYER_PANEL=hide
export GEOLIBRE_STYLE_PANEL=hide
jupyter lab
```

An unrecognized value for one of the four toggles is ignored with a warning; an
invalid `GEOLIBRE_APP_LAYOUT`, `GEOLIBRE_THEME`, or `GEOLIBRE_RENDERER` raises
`ValueError`. To switch the rendering engine of a displayed map, call
`m.set_renderer("cesium")`.

## Interactive scripting

Beyond adding data, the widget can **query the live app and react to it** — the
same surface as the in-app [Python Console](user-guide/python-console.md). These
calls round-trip to the running map, so the map must be displayed first (show
`m` in a cell), then run the queries in a later cell.

```python
m.get_center()                 # live [lng, lat], reflecting UI pans/zooms
m.get_bounds()                 # [west, south, east, north]
m.fly_to(-122.4, 37.8, zoom=10)
m.identify(-122.4, 37.8)       # features at a point, like clicking the map

# Layer objects: read and mutate layers, read their features
for layer in m.layers:
    layer.opacity = 0.6
features = m.layers[0].get_features()   # list of GeoJSON Feature objects

# Run a processing algorithm; result layers are added to the map
m.list_algorithms()
m.run_algorithm("buffer", {"layer": layer_id, "distance": 1000})

# Read back what the user selected or drew on the map
m.get_selected_features()      # the clicked feature(s) as Feature objects
m.get_drawn_features()         # features sketched with the Geo Editor
m.user_rois                    # the drawn ROIs as a GeoJSON FeatureCollection
m.get_drawn_features(as_gdf=True)   # the same, as a GeoDataFrame (needs GeoPandas)

png = m.to_image()             # PNG bytes (or m.to_image("map.png"))
m.to_html("map.html")          # standalone HTML embedding the live project
m.to_html("light.html", mode="maplibre")  # lightweight page drawn with MapLibre GL JS
```

React to user interaction with event callbacks:

```python
m.on_click(lambda e: print("clicked", e["lngLat"]))
m.on_selection_change(lambda e: print("selected", e))
m.on_layer_change(lambda e: print("layers", e["layerIds"]))
```

!!! note "Blocking queries"
    Interactive queries block the kernel until the app replies (via
    `jupyter_ui_poll`, installed automatically). Pass `timeout=` for slow calls,
    e.g. `m.run_algorithm(..., timeout=300)`. Every query method also has an
    `*_async()` variant (`await m.get_center_async()`, `await m.fly_to_async(...)`,
    ...) that awaits the reply instead of blocking a thread — the right choice
    inside `async` code, such as a Shiny for Python app, where the blocking
    variants can only run on a worker thread.

## API reference

### Interactive queries, events & processing

| Method | Description |
| --- | --- |
| `get_view()` / `get_center()` / `get_bounds()` | Read the live camera / center / viewport bounds. |
| `fly_to(lng, lat, zoom=, bearing=, pitch=, duration=)` | Animate the camera. |
| `fit_bounds([w, s, e, n])` | Fit the camera to a bounding box. |
| `zoom_to_bounds([w, s, e, n])` / `zoom_to_layer(layer)` | Leafmap-style view helpers; layers may be addressed by id, name, or handle. |
| `identify(lng, lat, layer_id=None)` | Query rendered features at a point. |
| `get_features(layer_id)` | A layer's features as `Feature` objects. |
| `get_selected_features(as_gdf=False)` | The feature(s) selected in the app, as `Feature` objects (or a GeoDataFrame). |
| `get_drawn_features(as_gdf=False)` / `user_rois` | Features drawn with the Geo Editor; `user_rois` returns them as a FeatureCollection. |
| `layers` / `get_layer(id)` | `Layer` handles (read state; set `name`/`visible`/`opacity`, `set_style`, `get_features`, `zoom_to`, `remove`). |
| `layer_names` / `find_layer(name)` / `find_layer_index(name)` | Inspect layers by display name. |
| `set_layer_visibility(layer, visible)` / `set_layer_opacity(layer, opacity)` | Change a layer by id, name, or handle. |
| `list_algorithms()` | Available processing algorithms (`id`, `parameters`, …). |
| `run_algorithm(id, parameters=None, timeout=)` | Run an algorithm; returns `{logs, resultLayerIds}`. |
| `run_model_builder(graph, timeout=)` | Run a serialized Model Builder graph in the displayed app. |
| `list_whitebox_tools()` / `run_whitebox_tool(tool_id, parameters=None, timeout=)` | List, or run in the browser via WASM, the bundled Whitebox tools; `run_whitebox_tool` returns `{logs, resultLayerIds}`. |
| `to_image(path=None, timeout=)` | Capture the map as PNG bytes, or write to `path`. |
| `to_html(path=None, title=, width=, height=, app_url=, mode="iframe", timeout=)` | Export a standalone HTML page that embeds the current project (credentials redacted) in this map's `app_layout` and `theme`; returns the HTML or writes to `path`. `mode="maplibre"` instead asks the displayed map for the page of Export as lightweight HTML, which draws the layers with MapLibre GL JS without loading the app (needs the map shown with a running kernel; click popups follow `set_identify`, and without it open on every layer, as in the Project menu's export; layers it cannot draw are named in a warning). `to_html_async(path=None, title=, timeout=)` is the async variant of `mode="maplibre"` only (it also needs the displayed map). |
| `on(event, cb)` / `on_click` / `on_selection_change` / `on_layer_change` | Register event callbacks; returns an unsubscribe function. |
| `request(method, params=None, timeout=)` | Low-level command primitive behind the methods above. |
| `request_async(method, params=None, timeout=)` | Awaitable counterpart of `request()`; each query/processing method above has an `*_async()` twin. |

### Data, view & projects

| Method | Description |
| --- | --- |
| `Map(center, zoom, basemap=, renderer=, height=, app_layout=, layout=, theme=, server_proxy=, toolbar=, layer_panel=, style_panel=, status_bar=)` | Create a map. `app_layout` picks the app chrome, and `toolbar`/`layer_panel`/`style_panel`/`status_bar` show or hide single parts of it (see [Show or hide parts of the UI](#show-or-hide-parts-of-the-ui)); `layout` takes an `ipywidgets.Layout`, as on any widget, and its `height` also sizes the map. Passing a chrome string as `layout=` still works but is deprecated. |
| `add_geojson(data, name=, **style)` | Add GeoJSON from a dict, file path, URL, JSON string, or GeoDataFrame. |
| `add_gdf(gdf, name=, column=None, **style)` | Add a GeoDataFrame, optionally as a choropleth. |
| `add_csv(data, x="longitude", y="latitude", name=, **style)` / `add_xy_data(...)` | Add points from a CSV path, URL, text, DataFrame, or row mappings. |
| `add_marker(lng, lat, name=, properties=, color=, opacity=, radius=, stroke_color=, stroke_width=, shape=, size=, icon=, **style)` | Add a single point marker (`properties` appear on click). |
| `add_markers(points, name=, color=, opacity=, radius=, stroke_color=, stroke_width=, shape=, size=, icon=, **style)` | Add point markers from `(lng, lat)` pairs, `{lng/lon/x, lat/y, …}` dicts, GeoJSON, or a GeoDataFrame. |
| `add_circle_markers(points, name=, radius=, **style)` | Add circle markers with an explicit `radius`. |
| `add_marker_cluster(points, name=, cluster_radius=, cluster_max_zoom=, **style)` | Add clustered point markers. |
| `add_heatmap(points, name=, radius=, intensity=, color_ramp=, weight_field=, **style)` | Add point data using the density heatmap renderer, optionally weighted by a numeric field (each weight is divided by the field's maximum, so the heaviest point counts as one unweighted point). |
| `add_choropleth(data, column, name=, class_count=, colormap=, scheme=, **style)` | Add a GeoJSON layer with graduated symbology computed from a numeric `column`. |
| `add_data(data, column=None, name=, **kwargs)` | Add data; a choropleth when `column` is given, else a plain GeoJSON layer (leafmap parity). |
| `add_vector(data, name=, render_mode=, data_format=, source_layer=, **style)` | Add a vector dataset from a URL (GeoParquet, FlatGeobuf, zipped Shapefile, GeoJSON, …) or a local file (read via GeoPandas and inlined). |
| `add_geoparquet(data, name=, **style)` | Add a GeoParquet dataset (URL or local file). |
| `add_flatgeobuf(data, name=, **style)` | Add a FlatGeobuf dataset (URL or local file). |
| `add_shp(data, name=, **style)` | Add a Shapefile (zipped URL or local `.shp`). |
| `add_kml(data, name=, **style)` / `add_gpkg(data, name=, layer=None, **style)` | Add KML/KMZ or GeoPackage data. |
| `add_polyline(polyline, name="Polyline", precision=5, unescape=False, **style)` | Add an Encoded Polyline layer from a string or list of strings (precision 5 or 6). |
| `add_vector_tiles(url, name=, source_layers=, source_layer=, **style)` | Add a vector tile layer from a TileJSON endpoint. |
| `add_pmtiles(url, name=, tile_type=, source_layers=, **style)` | Add a PMTiles archive (vector or raster). |
| `add_tile_layer(url, name=, tile_size=, attribution=, bounds=, **style)` | Add a raster XYZ tile layer. |
| `add_ee_layer(ee_object, vis_params=, name=, shown=, opacity=)` | Add an authenticated Google Earth Engine object as raster tiles (needs `earthengine-api`). |
| `add_planetary_computer(collection, item=, name=, datetime=, bbox=, preset=, assets=, expression=, rescale=, colormap=, max_cloud_cover=, visible=, opacity=)` | Add Microsoft Planetary Computer imagery by collection id: one STAC `item`, or without it a mosaic of every item matching `datetime` and `max_cloud_cover`. No credentials and no network access while authoring; the app's Planetary Computer panel builds and can restyle the layer (MapLibre renderer). |
| `add_wms(endpoint, layers, name=, styles=, image_format=, transparent=, tile_size=, version=, crs=, bounds=, **style)` | Add a WMS layer (GetMap, tiled raster). `bounds` is `[west, south, east, north]`, needed for zoom-to-layer. `crs` defaults to `EPSG:3857`; for a server without Web Mercator pass a CRS it lists: preferably a geographic one (`EPSG:4326`, `EPSG:4258`, `EPSG:6706`, or `CRS:84` with `version="1.3.0"`), otherwise a projected `EPSG:<code>` such as `EPSG:25832`, which the desktop app warps from its EPSG tables. Only the desktop app redraws those tiles into Web Mercator: the web build and `to_html` pages still send the Web Mercator BBOX, so such a layer stays blank there. |
| `add_wmts(url, name=, tile_size=, bounds=, **style)` | Add a WMTS layer from a tile URL template. |
| `add_wfs(endpoint, type_name, name=, version=None, output_format=, srs_name=, max_features=, **style)` | Add a WFS layer (GetFeature GeoJSON, fetched and inlined). With an omitted or blank `version`, infer a form-supported version from the endpoint only when decoded `SERVICE` is absent, blank, or WFS; numeric `2.0`, `1.1`, and `1.0` patch variants are canonicalized, and other inferred values default to `2.0.0`. A nonblank explicit version is stripped and used as-is. |
| `add_cog(url, name=, bands=, colormap=, rescale=, **style)` | Add a Cloud Optimized GeoTIFF (URL or a kernel-side local GeoTIFF path). |
| `add_raster(source, name=, url=, bands=, colormap=, rescale=, array_args=, **style)` | Add a COG/GeoTIFF URL or path, or an xarray DataArray/Dataset (xarray needs `geolibre[raster]`). |
| `add_lidar(url, name=None, **style)` | Add a LAS, LAZ, COPC or EPT point cloud by URL (COPC/EPT stream by level of detail). |
| `add_icesat2(source, name=None, *, beams=None, fields=None, quality_filter=True, bbox=None, max_points=100000, color_by=None, colormap="viridis", **style)` | Add ICESat-2 ATL06 or ATL08 footprints from a local HDF5 granule as a point layer, read like the app's Add Data → ICESat-2 / GEDI (quality filter, `beam`, `beam_type`, `time`, `distance_km`; needs `geolibre[spaceborne]`). |
| `add_gedi(source, name=None, *, beams=None, fields=None, quality_filter=True, bbox=None, max_points=100000, color_by=None, colormap="viridis", **style)` | Add GEDI L2A, L2B or L4A shots from a local HDF5 granule the same way (`rh98`, `cover` or `agbd` by default; needs `geolibre[spaceborne]`). |
| `point_cloud_annotations()` | Read the point labels, instance ids, custom classes, 3D boxes and 3D vectors saved by the app's [point cloud annotator](user-guide/point-cloud-annotation.md). Labels and instance ids are keyed by source URL, then node key and point index; `geolibre.project.apply_point_labels` writes a whole-file source's labels onto `laspy` classification. |
| `prelabel_point_cloud(url, input_file, tool="ground", only_unclassified=True)` | Run the annotator's Whitebox pre-label on a local copy of a LiDAR layer and save the changed classes as its labels (`ground` or `ground-vegetation`; needs `geolibre[pointcloud]`). |
| `write_labeled_point_cloud(url, input_file, output_file)` | Write a local copy of a LiDAR layer's LAS/LAZ/COPC file with the saved labels and instance ids applied, streaming files larger than memory (needs `geolibre[pointcloud]`). |
| `set_point_cloud_classes(classes)` | Define the annotator's custom classes, e.g. `[{"code": 64, "name": "Car", "color": "#e11d48"}]` (codes 19-255); the LiDAR layer draws them in their colour and names them in its legend. |
| `add_3d_tiles(url=None, name=, ion_asset_id=, altitude_offset=, request_headers=, **style)` | Add a 3D Tiles `tileset.json` URL, an ArcGIS I3S scene layer (`.../SceneServer/layers/<n>`), or a Cesium Ion tileset by asset id (3D globe only). |
| `add_cesium_ion(asset_id, name=, kind="3d-tiles", altitude_offset=, **style)` | Add a Cesium Ion asset by id: a 3D Tiles tileset or (`kind="imagery"`) an imagery layer. Renders on the 3D globe, with the app's Ion token. |
| `add_czml(url=None, name=, data=, source_path=, **style)` | Add a CZML (Cesium Language) dynamic 3D scene by URL or inline packets: orbits, vehicle tracks, moving models. Renders on the 3D globe, which follows the document's clock. |
| `add_cesium_kml(url=None, name=, data=, source_path=, **style)` | Native KML/KMZ on the globe with document styles and overlays. Supply a URL, inline XML, or a KMZ data URL; use `add_kml` for vector conversion. |
| `add_video(urls, coordinates, name=, **style)` | Add a georeferenced video (four `[lng, lat]` corners). |
| `add_arcgis_layer(url, name=, service=, tiled=False, sublayers=, rendering_rule=, max_features=, bounds=, attribution=, **style)` | Add an ArcGIS REST MapServer or ImageServer (`service="map"`/`"image"`, dynamic export or a validated public image cache with `tiled=True`) or a FeatureServer layer (`service="feature"`, features in view loaded when the project opens with the MapLibre renderer). Cached mode reads at most 2 MiB of metadata with a 30-second socket inactivity timeout and an elapsed-time check between reads and refuses dynamic-only options, incompatible grids and raw LERC. |
| `add_arcgis_vector_tile_layer(url, name=, bounds=, attribution=)` | Add an ArcGIS VectorTileServer drawn with the service's own default style. The description (2 MiB cap) and style (8 MiB cap) are read now, each with a 30-second deadline, and stored on an `arcgis` layer exactly as the app saves one, so the project opens with the same cartography. Styles the app cannot draw are refused. No tokens or portal items. |
| `add_zarr(url, variable, name=, selector=, clim=, colormap=, bounds=, crs=, spatial_dimensions=, icechunk_branch=None, **style)` | Add one variable of a Zarr data cube. `selector` picks a slice by array position (`{"time": {"selected": 0, "type": "index"}}`) or coordinate value (`{"band": "B04"}`; MapLibre renderer only, so use the position on the globe or ArcGIS). Public HTTP(S) Icechunk repositories reopen on the saved branch: pass `icechunk_branch="main"` or an encoded `#icechunk=...` URL. Local session stores cannot be saved. Default `Map` exports redact credential query parameters from the URL, but `save_project(..., keep_credentials=True)` and the low-level `authoring.save_project` keep them, and `icechunk_branch` does not remove them. |
| `add_sql_query_layer(data, sql, name=, ...)` / `add_streaming_layer(name, protocol, url, ...)` | Add a DuckDB SQL query layer (snapshot + SQL definition) or a persisted real-time streaming layer (WebSocket, SSE, MQTT, or OGC SensorThings). |
| `add_model(...)` / `remove_model(model)` / `list_models()` | Author, remove, or inspect reusable Model Builder workflows stored in the project. |
| `add_app_parameter(...)` / `set_app_parameters(parameters)` / `remove_app_parameter(param_id)` / `list_app_parameters()` | Author, replace the full list of, remove, or list reactive `appParameters` controls (`number`, `select`, `boolean`, `date-range`, `aoi`); `set_app_parameters(parameters)` replaces all saved parameters rather than merging updates. |
| `add_basemap(basemap)` / `set_basemap(basemap)` | Set the background basemap. |
| `split_map(left_layers=None, right_layers=None, orientation=, position=, control_position=)` | Add a swipe (split-map) comparison slider between two layer sets. |
| `set_map_legend(title=None, position=, group_by_layer=, visible=, collapsed=)` | Show the map legend (Controls → Legend), whose rows come from each visible layer's symbology. One per map; calling it again updates it. |
| `add_legend(title=None, legend_dict=, labels=, colors=, builtin=, position=, shape=)` | Add a legend from a `{label: color}` dict, parallel `labels`/`colors`, or a `builtin` preset (`"nlcd"`, `"esa_worldcover"`). |
| `add_colorbar(colormap=, vmin=, vmax=, label=, units=, colors=, orientation=, position=)` | Add a colorbar for a continuous raster, from a named colormap or custom `colors`. |
| `add_colormap(colormap, vmin=, vmax=, label=, **kwargs)` | Add a colorbar from a named colormap (leafmap-style alias of `add_colorbar`). |
| `set_center(lng, lat, zoom=None)` | Center (and optionally zoom) the map. |
| `set_center_zoom(lng, lat, zoom=None)` | Alias of `set_center` (leafmap compatibility). |
| `set_zoom(zoom)` / `set_bearing(bearing)` / `set_pitch(pitch)` / `fit_project_bounds(bounds)` | Persist camera changes without requiring the widget to be displayed. |
| `center` / `zoom` / `bearing` / `pitch` / `basemap` / `name` | Read persisted project and camera state; `name` is writable. |
| `rename_layer(layer, name)` / `move_layer(layer, index)` / `duplicate_layer(layer, name=)` / `show_layer(layer)` / `hide_layer(layer)` | Manage layers by id, name, or `Layer` handle. |
| `layer_properties(layer)` / `column_values(layer, column)` / `describe()` | Inspect inlined data and summarize a project without a browser round trip. |
| `remove_layer(layer_id)` / `clear_layers()` | Remove one layer by id, name, or handle, or remove all layers. |
| `set_popup(layer, fields=None, click=, hover=, title=, title_expression=, body_expression=, show_feature_id=, max_width=, image_height=, tooltip=, merge=False)` | Choose what a click popup shows for a layer, and how each value is formatted. |
| `set_tooltip(layer, fields=True)` / `clear_popup(layer)` | Turn a hover tooltip on (or off), or drop the popup config and restore the default popup. |
| `set_layer_metadata(layer, merge=False, title=, abstract=, keywords=, license=, attribution=, contact=, lineage=, temporal_extent=, links=)` / `clear_layer_metadata(layer)` | Describe a layer for catalogs (the app's Metadata dialog, its STAC Item export and GeoParquet export metadata). Emails, dates (ISO 8601) and link URLs are validated. `Layer.descriptive_metadata` reads it back. |
| `set_layer_filter(layer, expression)` | Hide a layer's features that do not match a boolean MapLibre expression, e.g. `[">=", ["get", "pop"], 100000]` (the filter Select by Expression → Filter layer saves). `None` clears it. |
| `add_quick_filter(layer, field, kind, ...)` / `set_quick_filters(layer, filters)` / `remove_quick_filter(layer, filter_ref)` / `list_quick_filters(layer)` | Author, replace, remove, or inspect per-layer interactive `quickFilters` controls (`categorical`, `range`, `date`, `text`). |
| `set_layer_derivation(layer, kind=None, ...)` | Attach, update, or clear a reactive `layer.derivation` spec (`vector-tool`, `sql-query`, `model-graph`). |
| `classify_bivariate_layer(layer, x_field, y_field, grid_size=3, method="quantile", palette="stevens-pink-blue", ...)` | Symbolize an inlined GeoJSON layer as a 3x3 or 4x4 bivariate choropleth using a MapLibre `case` expression and persist bivariate legend metadata. |
| `set_floor_picker(layer, field="level", level=None, mode=None)` | Link a multi-floor layer to the app's on-map [floor picker](user-guide/styling.md#floor-picker) and choose the floor shown (`"0"`, `-1`), with `mode="only"` (the default) or `"below"` for that floor and the ones under it. `level=None` keeps the floor already shown, and `mode="all"` shows every floor. The floor's values are resolved from the layer's inline GeoJSON; without it the app resolves them once it loads the layer's features, and tile-backed layers are not narrowed. Reads OpenStreetMap `level` values such as `"0;1"`. The floor is shared by every linked layer; `field=None` unlinks. |
| `set_labels(layer, field=None, expression=None, enabled=None, **options)` | Label features from a property or a text expression. Options: `placement`, `size`, `color`, `halo_color`, `halo_width`, `min_zoom`, `max_zoom`, `allow_overlap`, `anchor`, `offset_x`, `offset_y`, `rotation`, `max_width`, `transform`, `number_format`, `number_decimals`, `number_locale`, `dedupe`, and the data-defined `size_expression`, `color_expression`, `opacity_expression`, `visibility_expression`, `priority_expression`. Settings left out keep their values. |
| `set_plugin_state(plugin_id, state=None, position=, activate=True, allow_unknown=False, clear=False)` | Store a plugin's saved project state (the blob it restores on open) for a built-in id in `geolibre.project.PLUGIN_STATE_IDS`, or an external plugin's id with `allow_unknown=True`. `state` must be plain JSON; omit it to change only `position`/`activate`. `clear=True` removes the stored state and leaves activation alone. |
| `set_story_map(**settings)` | Set the [story map](project-format.md#story-map)'s `title`, `subtitle`, `byline`, `footer`, `theme`, `show_markers`, `marker_color`, `inset`, `inset_position`, `hide_chapter_nav`, `start_slide`, `end_slide`. |
| `add_story_chapter(title, description=, center=, zoom=, pitch=, bearing=, image=, alignment=, hidden=, map_animation=, rotate_animation=, on_enter=, on_exit=, index=)` | Add a story chapter; camera values left out come from the saved view. `on_enter`/`on_exit` fade layers: `[{"layer": "Cities", "opacity": 1, "duration": 800}]`. |
| `move_story_chapter(chapter, index)` / `remove_story_chapter(chapter)` | Reorder or drop a chapter by id, title, or 0-based index. |
| `add_bookmark(name, center=, zoom=, pitch=, bearing=, folder=, visible_layers=)` | Save a view to the Bookmarks panel; camera values left out come from the saved view. `folder` is a folder id or name (a new name creates it); `visible_layers` lists the layers (ids, names, or handles) to show when it is opened. |
| `remove_bookmark(bookmark)` | Drop a bookmark by id, name, or 0-based index. |
| `add_layer_group(name, layers=, parent=, collapsed=, visible=, opacity=)` / `set_layer_group(layers, group)` / `remove_layer_group(group)` | Group layers into (nested) Layers panel folders. A group's visibility and opacity apply on top of each member's; removing a group keeps its layers. |
| `add_dashboard_widget(layer, widget_type, **options)` / `remove_dashboard_widget(widget)` / `set_dashboard_columns(columns)` | Build the Dashboard panel (`histogram`, `scatter`, `bar`, `line`, `box`, `pie`, `indicator`, `selector`, `list`). Options such as `field`, `category`, `aggregation` are validated the way the app reads them. |
| `set_print_layout(reset=False, **settings)` | Set Print Layout composer settings (`title`, `paper_size`, `show_inset`, `grid_type`, `map_frame_box`, `element_offsets`, ...). With `reset=False`, unspecified settings are preserved and `element_offsets` merges by element name. With `reset=True`, all settings, including the title, return to defaults before the supplied settings apply. |
| `set_identify(layer="all")` | Arm the Identify tool so a click opens the popup: on one layer (id, name, or handle), on a list of layers, on every visible layer (`"all"`), or off (`None`). |
| `show_control(name, visible=True, *, collapsed=None, distance_unit=None, area_unit=None)` / `hide_control(name)` | Show or hide a toolbar panel (`bookmark`, `search`, `measure`, `minimap`, `print`) or a built-in map control (`navigation`, `fullscreen`, `compass`, `geolocate`, `globe`, `scale`, `attribution`, `logo`). `collapsed=True` opens `measure` or `minimap` as just its on-map button; `distance_unit` and `area_unit` set Measure's starting units. |
| `set_overview_map(visible=True, collapsed=, position=, width=, height=, zoom_offset=, layers=, basemap=)` | Show a small locator map in a corner of the map. `layers` is `"same"` (the main map's visible layers), `"none"`, or a list of layers. Each call shows the map unless `visible=False`; other settings left out keep their saved value. |
| `set_projection(projection)` / `projection` | Draw the map as a `"globe"` (the default) or flat `"mercator"` map; saved in the project. |
| `to_project(keep_credentials=False)` | Return the current project as a dict, credentials redacted unless `keep_credentials=True`. |
| `load_project(src)` | Replace the project from a dict, JSON string, or `.geolibre.json` path. |
| `save_project(path, keep_credentials=False)` | Write the current project to a `.geolibre.json` file, credentials redacted unless `keep_credentials=True`. |

Style keyword arguments (for example `fillColor`, `strokeColor`, `strokeWidth`,
`circleRadius`) map to the GeoLibre [layer style fields](project-format.md).

WFS, Zarr, video, and ArcGIS builders reject URLs containing embedded
usernames or passwords, which browser fetch cannot use. Signed query URLs for
WFS, Zarr, and video remain supported in trusted local projects. `Map.save_project`
and `Map.to_project` redact credentials by default; `keep_credentials=True`
preserves them for private use. Low-level `authoring.save_project` and MCP file
edits preserve the existing project's contents, so use a redacted Map export
when sharing a project.

### Marker symbology

`add_marker` and `add_markers` take the common point-symbology settings as named
arguments, so you do not have to know the underlying style keys:

```python
m.add_markers(points, color="#e11d48", radius=8, stroke_color="#ffffff", stroke_width=2)
m.add_markers(points, shape="pin", color="#e11d48", size=32)
m.add_markers(points, icon='<svg viewBox="0 0 24 24">…</svg>', size=28)
```

A point layer draws two ways. By default it is a MapLibre circle sized by
`radius`. Passing `shape`, `size`, or `icon` switches it to a **marker sprite**:
one of `circle`, `square`, `triangle`, `diamond`, `star`, `cross`, `pin`, or
`custom` (which needs `icon`, raw SVG markup or a data URL).

The two modes take different settings, and mixing them is an error rather than a
silent no-op. A sprite layer replaces the circle layer outright and draws its own
white halo, so `opacity`, `radius`, `stroke_color`, and `stroke_width` are
circle-only and are rejected when `shape`/`size`/`icon` is also given — use
`size` for a sprite's size. A sprite's `color` must be a hex color, because the
sprite baker accepts nothing else and would otherwise fall back to the default
blue in silence.

Where a named argument and its underlying style key are both passed
(`add_markers(pts, radius=8, circleRadius=20)`), the raw style key wins — it is
the low-level escape hatch.

### Popups and tooltips

Without any configuration, clicking a feature while Identify is armed shows
the layer name and every visible property, and there is no hover tooltip. Every `add_*` method that
takes style overrides accepts `popup=` and `tooltip=` to change that (the
exception is `add_ee_layer`, which has a fixed signature), and `set_popup` /
`set_tooltip` / `clear_popup` change it on a layer that already exists.

```python
m.add_markers(
    points,
    popup={
        "title": "name",                 # heading, instead of the layer name
        "fields": [
            {"field": "name", "label": "Site"},
            {"field": "photo", "kind": "image", "label": "Photo"},
            {"field": "url", "kind": "link", "link_label": "Read more"},
            {"field": "pop", "kind": "number", "thousands": True, "suffix": " people"},
            {"field": "surveyed", "kind": "date", "date_format": "datetime"},
        ],
    },
    tooltip="name",
)

m.set_popup("Sites", ["name", "pop"], title="name")   # replace the config
m.set_tooltip("Sites", ["name"])                       # add a hover tip
m.set_popup("Sites", click=False)                      # no popup on click
m.clear_popup("Sites")                                 # back to the default
```

Popups open only while the Identify tool is armed, which in the app is the
Identify button on a layer or the "Identify visible layers" button in the Layers
panel header. `set_identify` arms it from Python, and can run before the map is
displayed. Identify covers one layer, a list of layers, or every visible layer,
and hover tooltips pause while it is armed:

```python
m.set_identify()                 # every visible layer
m.set_identify("Sites")          # one layer
m.set_identify(["Sites", "Roads"])  # only these layers
m.set_identify(None)             # off

m.show_control("bookmark")       # open the Bookmarks panel
m.show_control("search")         # open the place search box
m.hide_control("globe")          # hide the globe/flat toggle button
m.set_projection("mercator")     # draw a flat map instead of a globe

# Measure as just its ruler button, in US units, until a viewer clicks it.
m.show_control("measure", collapsed=True, distance_unit="feet", area_unit="acres")
```

`save_project`, `to_project` and `to_html` save the Identify target and the
controls in the project's `interaction` block, so the saved file or HTML page
opens the same way, and `load_project` reads them back. `set_projection` is
saved as a project preference.

`popup=` also accepts shorter forms: a single property name (`popup="name"`), a
list of names (`popup=["name", "pop"]`), a list of field mappings, or `False` to
suppress the click popup. The full mapping form above takes the same keys as
`set_popup` — `fields`, `click`, `hover`, `title`, `title_expression`,
`body_expression`, `show_feature_id`, `max_width`, `image_height`, `tooltip` —
and rejects a key it does not know, so a misspelling is an error rather than a
setting that quietly does nothing. Those keys belong *inside* `popup=`; passed
to `add_markers` directly they would be taken for style keys. The two sizes are
the exception: `popup_max_width=` and `popup_image_height=` work as top-level
arguments on every `add_*` method too, for when a wider popup is the only
change you want. `tooltip=` takes a property name, a list of names, `True` to
put every configured popup field in the tip, or `False` to turn it off.

A field's `kind` decides how the value renders:

| `kind` | Renders as |
| --- | --- |
| `auto` (default) | Text, except an inline base64 raster data URL, which becomes a thumbnail. |
| `text` | Text, with `prefix`/`suffix` applied. |
| `number` | A localized number; `decimals`, `thousands`, `prefix`, `suffix`, `rank`. |
| `date` | A localized date; `date_format` is `date`, `datetime`, `time`, `iso`, or `year`. |
| `link` | An `http(s)` value becomes a link, labelled `link_label`. |
| `image` | An `http(s)` value or inline base64 raster data URL becomes a thumbnail. |

`rank` on a `number` field adds where the feature stands among the layer's
features under the value in the click popup, such as "12th highest of 67".
`"highest"` makes the largest value 1st and `"lowest"` the smallest:

```python
m.add_geojson(
    counties,
    popup=[
        "name",
        {"field": "pop", "kind": "number", "thousands": True, "rank": "highest"},
    ],
)
```

Features that share a value share a place, and a feature with no number in the
field is left out of the ranking. The app works the rank out from the layer's
own features, so it shows on a layer that carries them, such as one added with
`add_geojson` or `add_markers`, and not on a tile layer or one that loads only
the features in view (`add_arcgis_layer`).

### Sizing the popup and its pictures

The popup is 520 px wide by default (420 px when it carries a picture, which it
lets you drag wider), and a picture inside it draws at most `min(50vh, 420px)`
tall. `max_width` and `image_height` change both, in CSS pixels:

```python
m.add_markers(
    sites,
    shape="pin", color="#e11d48", size=32,
    popup={
        "title": "name",
        "max_width": 640,       # 288–1200; the viewport still caps it
        "image_height": 420,    # 40–1200
        "fields": [
            {"field": "photo", "kind": "image", "label": "Photo"},
            {"field": "url", "kind": "link", "link_label": "Read more"},
        ],
    },
    tooltip="name",
)

# The same two settings as top-level arguments, on any add_* method:
m.add_markers(sites, popup=["name", "photo"], popup_max_width=640, popup_image_height=420)

# Or on a layer that already exists (merge=True keeps the fields):
m.set_popup("Sites", max_width=640, image_height=420, merge=True)
```

A thumbnail keeps its aspect ratio, so a landscape photo needs the **width** to
grow before it can use the extra height — raise `max_width` alongside
`image_height`. A size outside the range the app renders is an error rather
than a value silently clamped on the map, and clicking a picture still opens it
full-size in a lightbox whatever the popup's own size is.

Two rules worth knowing before you port a popup from another library:

- **Raw HTML in a property is not rendered as markup, and neither is Markdown.**
  A popup value that arrives from a GeoJSON file is untrusted, so it is written
  as text rather than parsed. Use `kind="image"` and `kind="link"` for pictures
  and links, and
  `body_expression` (a [MapLibre expression](https://maplibre.org/maplibre-style-spec/expressions/),
  as JSON text) when you want a composed sentence instead of a table:
  `body_expression='["concat", ["get", "name"], " — ", ["get", "county"], " County"]'`.
  The one exception is a KML `description` property, whose known markup is
  sanitized and rendered, so a converted KML keeps its description card.
- **A tooltip needs fields flagged for hover, and flagging them narrows the
  click popup.** The two share one field list: the tooltip shows the entries
  flagged for hover, and the click popup shows *every* entry — but only falls
  back to "all visible properties" while that list is empty. So

  ```python
  m.add_markers(points, tooltip="name")     # click popup now shows ONLY name
  ```

  because naming a tooltip field creates the list. To keep the full click popup,
  list the fields you want on click as well, and flag one for hover:

  ```python
  m.add_markers(points, popup=["name", "pop", "county"], tooltip="name")
  ```

  A tooltip that could never show anything is an error rather than a tip that
  silently never appears — including one whose only flagged field is an
  `image`, since images are dropped from tooltips (their value is a URL, which
  would become the whole tip). The click popup still shows the picture.

## Use in marimo

[marimo](https://marimo.io/) can render GeoLibre's anywidget, but its browser
may not be able to reach the random `127.0.0.1` port where GeoLibre normally
serves the bundled app. The symptom is an iframe displaying
`127.0.0.1 refused to connect`. Point the widget at GeoLibre's hosted app before
displaying it:

```python
from geolibre import Map

m = Map(center=(-100, 40), zoom=4)
m._app_url = "https://web.geolibre.app/"
m.add_basemap("dark")
m.add_vector(
    "https://data.source.coop/giswqs/opengeos/world_cities.geojson",
    name="World cities",
)
m
```

This uses the same project-sync bridge as the regular widget; only the app's
location changes. Set `_app_url` before returning `m` from the cell so the
iframe uses the hosted URL on its first render.

The example uses `add_vector()` so the hosted browser app fetches the remote
GeoJSON directly. `add_geojson(url)` instead downloads and inlines the file in
Python, which can fail when a data host rejects Python's HTTP client.

Because the hosted app cannot access files exposed by the kernel's temporary
localhost server, use hosted URLs for rasters and other sources the browser
loads directly. Local GeoJSON, CSV, and vector files that GeoLibre reads in
Python and inlines into the project continue to work. The `_app_url` attribute
is currently an internal compatibility workaround rather than a public
constructor option.

**Privacy:** The widget sends its synchronized project, including any inlined
local data, to the origin in `_app_url` through `window.postMessage`. Use only a
trusted app URL, or host the GeoLibre app yourself, when working with sensitive
data.

## How it works

The wheel bundles the GeoLibre web build. On first `Map()` or `DashMap()`
construction the package lazily starts a small localhost static server that
serves the bundled app; the widget renders that app in an iframe and exchanges
the project over `window.postMessage`. Adding data from Python rewrites the
synced project and pushes it into the app; UI edits flow back the same way.

<!-- markdownlint-disable MD046 -->

!!! note "Environment support"

    The interactive widget works in **local Jupyter, VS Code, Google Colab,
    JupyterHub / remote servers, and marimo**:

    - **Local Jupyter / VS Code** - the app is served directly from localhost.
    - **Google Colab** - routes through Colab's built-in port proxy
      (`google.colab.kernel.proxyPort`) automatically.
    - **JupyterHub** (including managed/shared hubs, detected at runtime via
      `JUPYTERHUB_SERVICE_PREFIX`) - the front-end probes two same-origin routes
      and uses whichever is live, so a host needs only **one** of them:
        - the Jupyter Server extension bundled with `geolibre`, mounted at
          `{base_url}geolibre/app/` on the notebook server's own origin. It is
          enabled automatically on `pip install geolibre` and needs no
          `jupyter-server-proxy` and no extra port, so it works on locked-down
          hubs that block raw-port proxying -- but it only registers after the
          Jupyter server restarts, since it loads from a startup config drop-in.
        - `jupyter-server-proxy` at `{base_url}proxy/{port}/`, which reaches the
          kernel's localhost bundle in the **running** server with no restart,
          wherever `jupyter-server-proxy` is installed.
    - **Other remote servers** (Binder, remote JupyterLab over SSH/network) -
      pass `Map(server_proxy=True)` to use that same dual-route remote path.
    - **marimo** - use the hosted app URL shown in [Use in
      marimo](#use-in-marimo); Jupyter's proxy and server-extension routes are
      not available in marimo.

    Set `Map(server_proxy=False)` to force the direct localhost path. If the app
    fails to load on a hub, either install `jupyter-server-proxy`, or confirm the
    extension is enabled with `jupyter server extension list` (look for
    `geolibre`; run `jupyter server extension enable geolibre` if absent) and
    **restart** the Jupyter server so the extension loads.

<!-- markdownlint-enable MD046 -->

!!! warning "URL fetching"

    `add_geojson(url)`, `add_csv(url)` / `add_xy_data(url)`, and `add_wfs()`
    fetch the URL from the **kernel**, following redirects, so a notebook can
    reach any host the kernel can. Every hop is checked, and a URL that resolves
    to a non-public address (private, loopback, or link-local — including cloud
    metadata endpoints such as `169.254.169.254`) is refused; responses are
    capped at 50 MB. Tile and service layers are fetched by the **browser**
    instead, so those can still point at a local server. Do not load untrusted
    `.geolibre.json` projects or URLs on a shared/multi-tenant kernel.

## MCP server

The same package ships an [MCP](https://modelcontextprotocol.io) server that
authors `.geolibre.json` projects from an AI client, with no notebook and no
running app involved:

```bash
pip install "geolibre[mcp]"
geolibre-mcp --root ~/maps
```

It builds projects through the same builders this package uses, so anything it
writes opens in the widget (and in the desktop and web apps) unchanged. See
[MCP server](mcp.md) for the tool list and client configuration.

The built-in Notebook panel's kernel client uses the same method budgets as Live MCP:
60 seconds for GeoJSON layer additions, feature reads, and image exports;
120 seconds for raster-byte additions; 30 minutes for algorithms and Whitebox
tools; and one hour for model graphs. Other requests keep the five-second
default. The kernel socket waits one second longer than the command budget so
the relay can report a result timeout. An accepted layer addition that times
out is not sent again; use `list_layers()` to find the layer when it completes.

## Building from source

The package lives in [`python/`](https://github.com/opengeos/GeoLibre/tree/main/python).
The two bundled frontends are built independently from the monorepo root:

```bash
npm install
npm run build:embed      # builds and stages the Jupyter/web app
npm run build:mcp-app    # builds and stages the standalone MCP App
python -m build python  # builds the wheel and sdist
python -m twine upload python/dist/*  # upload to PyPI
pip install -e python   # editable install for development
```

The packaging hook runs only the frontend builds whose staged outputs are
missing. Set `GEOLIBRE_FORCE_JS_BUILD=1` to refresh both when building from a
full checkout; a prebuilt sdist needs neither Node nor the monorepo sources.

Changes to Python code are picked up on kernel restart. Changes to the Jupyter
app require re-running `npm run build:embed` and restarting the kernel. For MCP
preview changes, run `npm run build:mcp-app` and restart the MCP client.

## Rendering engines and mixed pane layouts

```python
m = Map(renderer="cesium", center=(-100, 40), zoom=4)
m.set_map_layout(1, 2, view_kinds=["cesium", "maplibre"], sync_view=True)
pane_id = m.project["secondaryMapViews"][0]["id"]
m.set_renderer("cesium", pane_id=pane_id)
assert m.get_renderer() == "cesium"
```

Renderer choices are `"maplibre"`, `"mapbox"`, `"cesium"`, and `"arcgis"`.
Omitting `pane_id` targets the
primary map. Grid dimensions are 1–4; `view_kinds` contains one renderer per
pane, primary first. Existing pane IDs, cameras, and visibility overrides survive
layout resizing. Save the project normally to preserve `primaryRenderer` and
each secondary pane's `viewKind`. `DashMap(renderer="cesium")` selects the same
initial renderer; Dash callbacks can update these fields through `project`.
