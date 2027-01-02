# `geolibre-mcp` tool reference

Every tool that reads or writes a project takes `path`, the `.geolibre.json`
file, resolved against the workspace roots. Relative paths resolve against the
first root, so `city.geolibre.json` works without knowing the host layout.
`list_catalog` and the `live_*` tools take no path: the live tools move the
map open in Desktop instead of a file.

The server's own docstrings are the authority — this page is the map of the
surface, so you can pick the right tool before calling anything.

## Choosing an `add_*_layer` tool

Pick by what the data **is**:

| You have | Tool | Notes |
| --- | --- | --- |
| A GeoJSON URL, file, or literal | `add_geojson_layer` | Inlined into the project. Self-contained. **The only kind `classify_layer` can style.** Cap: 50 MB. |
| A supplied GeoJSON query result and its DuckDB SQL | `add_sql_query_layer` | Saves the snapshot. Refresh in the app re-executes SQL against the other project layers using SQL Workspace table names. |
| A big remote FlatGeobuf / GeoParquet / GeoJSON | `add_vector_layer` | Read in place, not copied. No attribute table in the file. |
| A Cloud Optimized GeoTIFF / COG | `add_raster_layer` | `bands`, `colormap`, `rescale`. |
| An XYZ raster tile template (`{z}/{x}/{y}.png`) | `add_tile_layer` | Basemaps like OSM go here, not `set_basemap`. |
| Satellite or aerial imagery with no URL in hand (Sentinel-2, Landsat, NAIP, a DEM) | `add_planetary_computer_layer` | Microsoft Planetary Computer by collection id: one STAC `item`, or a `datetime` mosaic. No credentials. MapLibre renderer. |
| A PMTiles archive, or a vector tile service | `add_tiles_layer` | `kind="pmtiles"` (with `tile_type`) or `kind="vector-tiles"`. |
| A WMS or WMTS endpoint | `add_ogc_layer` | `service="wms"` or `"wmts"`. |
| A WFS feature type | `add_wfs_layer` | Fetched by the app each time the project opens; the endpoint must return GeoJSON. |
| An ArcGIS REST MapServer, ImageServer, or FeatureServer layer | `add_arcgis_layer` | `service="map"`, `"image"`, or `"feature"`; `tiled=True` uses a validated public map/image cache. No tokens. A VectorTileServer goes to `add_arcgis_vector_tile_layer`. |
| An ArcGIS VectorTileServer | `add_arcgis_vector_tile_layer` | Drawn with the service's own style, read once and stored. Public services only (no tokens or portal items); metadata reads are capped at 2 MiB / 8 MiB with a 30-second deadline each. |
| A Zarr data cube (climate, ocean, imagery stacks) | `add_zarr_layer` | One `variable`, sliced with `selector`. For a public HTTP(S) Icechunk repository, set `icechunk_branch="main"`. Local stores need a session reader. |
| A georeferenced video | `add_video_layer` | `https://` URLs plus four corner coordinates. |
| A LAS/LAZ/COPC/EPT point cloud | `add_lidar_layer` | COPC and EPT stream by level of detail; the app's Point Cloud Annotation plugin can label it. |
| An ICESat-2 (ATL06, ATL08) or GEDI (L2A, L2B, L4A) `.h5` granule | `add_spaceborne_lidar_layer` | Local file in the workspace; needs `geolibre[spaceborne]`. `bbox` for a regional subset of a GEDI orbit. |
| An OGC 3D Tiles tileset or an ArcGIS I3S scene layer | `add_3d_tiles_layer` | `altitude_offset` to sit it on the ground; `ion_asset_id` instead of `url` for a Cesium Ion tileset; a `.../SceneServer/layers/<n>` URL is added as a scene layer. |
| A Cesium Ion asset (tileset or imagery) | `add_cesium_ion_layer` | 3D globe only: pair it with `set_renderer` / `primaryRenderer: "cesium"`. `kind="imagery"` for imagery. |
| A CZML (Cesium Language) dynamic scene: orbits, tracks, moving models | `add_czml_layer` | 3D globe only: `url` for a `.czml` document, or `data` for its packet array inline. The globe follows the document's `clock`. |
| Native KML/KMZ with document styling | `add_cesium_kml_layer` | 3D globe only. Supply `url`, inline XML in `data`, or a KMZ data URL. Package local icons and overlays in KMZ for sharing. |
| A WebSocket, SSE, MQTT, or OGC SensorThings stream configuration | `add_streaming_layer` | Persists the `streaming` config (trails, temporal window, geofences) and an initial GeoJSON snapshot; projects currently render the saved snapshot statically until live subscription startup is wired on project open. |
| A local Shapefile, GeoPackage, GeoParquet, FlatGeobuf, KML, CSV, TSV, or NDJSON file | `add_vector_file` | Reads from the workspace, reprojects to EPSG:4326, and inlines into the project (50 MB cap). |

Layers draw bottom-first. Every `add_*` takes an optional `index` (draw-order
position); omitted, the layer goes on top.

## Signatures

### Project lifecycle

```text
create_project(path, name="Untitled Project", center=None, zoom=None,
               basemap=None, overwrite=False)
describe_project(path)
get_point_cloud_annotations(path)
set_point_cloud_classes(path, classes)
prelabel_point_cloud(path, url, input_file, tool="ground", only_unclassified=True)
write_labeled_point_cloud(path, url, input_file, output_file, overwrite=False)
list_catalog()
```

`create_project` refuses to clobber a file that is not a readable GeoLibre
project even with `overwrite=True`, so a retry cannot destroy an unrelated
`package.json` sitting in a root.

`describe_project` reports inlined feature data as a count, never echoed back.

`get_point_cloud_annotations` reports, per point cloud URL, how many points the
app's annotator relabelled into each class and how many points each instance id
holds, the custom classes, the 3D vectors (polylines, polygons, keypoints),
plus every saved 3D box (with its status and attributes).

`set_point_cloud_classes` defines the annotator's custom classes (its label
schema): `[{"code": 64, "name": "Car", "color": "#e11d48"}]`, codes 19-255.
Existing labels, instances and boxes are kept; an empty list clears them.

`prelabel_point_cloud` runs the app's Pre-label classifiers (`ground`,
`ground-vegetation`) on a local copy of a LiDAR layer's file and saves the
changed classes as labels for the layer `url`. `write_labeled_point_cloud`
writes that local file with the project's labels (and instance ids) applied, as
full-resolution LAS/LAZ. Both need the `geolibre[pointcloud]` extra, and `url`
must be a LiDAR layer in the project.

`list_catalog` returns the basemaps, color ramp names, legend presets, and the
active workspace roots. Call it before guessing any of those names.

### Adding layers

```text
add_geojson_layer(path, name, data, style=None, index=None)
add_sql_query_layer(path, name, data, sql, style=None, index=None)
add_vector_layer(path, name, url, render_mode="geojson", data_format=None,
                 source_layer=None, style=None, index=None)
add_vector_file(path, name, input_file, data_format=None, source_layer=None,
                lon_field=None, lat_field=None, style=None, index=None)
add_raster_layer(path, name, url, bands=None, colormap=None, rescale=None,
                 style=None, index=None)
add_tile_layer(path, name, url, tile_size=256, attribution=None, index=None)
add_planetary_computer_layer(path, collection, item=None, name=None, datetime=None,
                             bbox=None, preset=None, assets=None, expression=None,
                             rescale=None, colormap=None, max_cloud_cover=None,
                             index=None)
add_ogc_layer(path, name, service, endpoint, layers=None, styles="",
              image_format="image/png", transparent=True, tile_size=256,
              version="1.1.1", crs=None, bounds=None, index=None)
add_wfs_layer(path, name, endpoint, type_name, version=None,
              output_format="application/json", srs_name="EPSG:4326",
              max_features=1000, index=None)
add_arcgis_layer(path, name, url, service="map", tiled=False, sublayers=None,
                 rendering_rule=None, max_features=None, bounds=None,
                 attribution=None, index=None)
add_arcgis_vector_tile_layer(path, url, name=None, bounds=None, attribution=None,
                             index=None)
add_zarr_layer(path, name, url, variable, selector=None, clim=None,
               colormap=None, bounds=None, crs=None, index=None, icechunk_branch=None)
add_video_layer(path, name, urls, coordinates, index=None)
add_tiles_layer(path, name, url, kind="pmtiles", tile_type="vector",
                source_layers=None, style=None, index=None)
add_lidar_layer(path, name, url, index=None)
add_spaceborne_lidar_layer(path, input_file, name=None, beams=None, fields=None,
                           quality_filter=True, bbox=None, max_points=100000,
                           color_by=None, index=None)
add_3d_tiles_layer(path, name, url=None, ion_asset_id=None, altitude_offset=0, index=None)
add_cesium_ion_layer(path, name, asset_id, kind="3d-tiles", altitude_offset=0, index=None)
add_czml_layer(path, name, url=None, data=None, index=None)
add_cesium_kml_layer(path, name, url=None, data=None, index=None)
add_streaming_layer(path, name, protocol, url, topic=None, entity_id_field=None,
                    timestamp_field=None, trail_max_points=None,
                    max_entities=None, temporal_window_ms=None,
                    poll_interval_ms=None, geofences=None, style=None,
                    index=None)
```

- `add_geojson_layer(data=...)` takes an `http(s)` URL, a workspace file path,
  or a literal GeoJSON object.
- `add_vector_layer(render_mode=...)`: `"geojson"` loads it into a GeoJSON
  source; `"tiles"` tiles it in the browser as you pan. `data_format` overrides
  the format detected from the URL (`flatgeobuf`, `geoparquet`, `geojson`).
- `add_vector_file(input_file=...)`: reads a local vector file inside the
  workspace (GeoJSON, NDJSON/GeoJSONL, CSV/TSV, Shapefile, GeoPackage,
  GeoParquet, FlatGeobuf, KML), reprojects to EPSG:4326, enforces the 50 MB
  inlined GeoJSON cap, and adds it as an inline GeoJSON layer. Use
  `source_layer` for multi-layer GeoPackages and `lon_field`/`lat_field` for
  CSV/TSV files.
- `add_raster_layer`: `bands` are **1-based** (`[1]` single-band, `[1, 2, 3]`
  RGB), and `rescale` is a list of `[min, max]` pairs, one per band
  (`[[0, 3000]]`). The COG URL must be publicly readable **and CORS-enabled** —
  the browser fetches the tiles directly.
- `add_planetary_computer_layer`: with `item` it draws that one STAC item;
  without it, a mosaic of every item matching `datetime` (`"start/end"`) and
  `max_cloud_cover`, e.g. a low-cloud Sentinel-2 summer composite
  (`collection="sentinel-2-l2a", datetime="2024-06-01/2024-08-31",
  max_cloud_cover=10`). Style it with a `preset` (sentinel-2-l2a: `true-color`,
  `false-color`, `ndvi`, `ndwi`, `nbr`, `ndbi`, `swir`; landsat-c2-l2:
  `true-color`, `false-color`, `ndvi`, `ndwi`, `nbr`, `thermal`; naip: `rgb`,
  `cir`, `ndvi`; cop-dem-glo-30 / cop-dem-glo-90: `elevation`, `hillshade`), or
  with `assets` / `expression` plus `rescale=[min, max]` and `colormap`. With
  none of them the collection's default preset applies. The layer stores no
  tile URL: GeoLibre's Planetary Computer panel builds it when the project
  opens (MapLibre renderer only), lists it in its Layers tab, and can restyle
  it. Give a mosaic a `bbox` so zoom-to-layer has an extent.
- `add_ogc_layer`: `layers` is required when `service="wms"`. `version` defaults
  to `1.1.1`; pass what the server advertises when it differs. For
  `service="wmts"`, `endpoint` is a full tile URL template. `bounds` is the
  layer's extent as `[west, south, east, north]`: a service layer has no
  geometry to derive it from, so without it "zoom to layer" has nowhere to go.
  Read it from the capabilities document: `EX_GeographicBoundingBox` for WMS,
  `ows:WGS84BoundingBox` for WMTS, which is where the WMS element is absent.
  Both are already lon/lat, unlike a WMS 1.3.0 `BoundingBox CRS="EPSG:4326"`,
  whose axis order servers often get wrong. Passing anything other than four
  values is an error rather than a silently dropped extent. `crs` is the CRS
  WMS tiles are requested in, `EPSG:3857` when omitted: check that the layer
  lists it in the capabilities, because a server without Web Mercator answers
  every tile with an XML exception and the layer stays blank. For such a
  server pass a CRS it does list, preferably a geographic one (`EPSG:4326`,
  `EPSG:4258`, `EPSG:6706`, or `CRS:84` with `version="1.3.0"`), otherwise a
  projected `EPSG:<code>` such as `EPSG:25832`: the desktop app redraws or
  warps those tiles into Web Mercator, while the web build and `export_html`
  pages cannot show them.
- `add_wfs_layer` stores only the GetFeature request; the app downloads the
  features when the project opens, so nothing is inlined. Omit `version` (or
  pass a blank value) to infer `2.0.0`, `1.1.0`, or `1.0.0` from the endpoint's
  first non-empty `VERSION` when decoded `SERVICE` is absent, blank, or WFS.
  Numeric patch variants map to those form-supported versions; all other
  inferred values use `2.0.0`. A nonblank explicit version is stripped and used
  as-is.
- `add_arcgis_layer`: `map` and `image` draw raster tiles from the service's
  `/export` or `/exportImage` endpoint (`sublayers` like `"0,2"` for a
  MapServer, `rendering_rule` such as `{"rasterFunction": "Hillshade"}` for
  an ImageServer). `feature` takes a layer URL ending in `/<id>` and loads the
  features in view on the MapLibre renderer. Pass `bounds` so zoom to layer
  works. `tiled=True` fetches public map/image metadata and validates its XYZ
  grid before saving a `/tile/{z}/{y}/{x}` source, tile size and zoom range.
  This mode refuses dynamic sublayers/rendering rules, incompatible grids and
  raw LERC caches; use the default export mode for dynamic rendering. Public
  metadata reads are limited to 2 MiB with a 30-second deadline checked before
  and after each read, including public-address checks on redirects. An
  in-flight socket read can delay reporting the deadline error until it
  finishes or reaches its 30-second socket timeout. The declared grid must stay within one
  pixel of the standard XYZ grid over each full zoom-level extent.
  Connection, redirects and headers use the socket inactivity timeout; elapsed
  time is checked only around body reads, without hard wall-clock cancellation.
- `add_zarr_layer`: `selector` fixes the non-spatial dimensions, by
  array position (`{"time": {"selected": 0, "type": "index"}}`) or coordinate
  value (`{"band": "B04"}`, MapLibre renderer only: use the position on the
  globe or ArcGIS); `clim` is the `[min, max]` color range. The app re-adds the layer through its Zarr control
  on open and gives it a new id.

### Editing

```text
update_layer(path, layer, name=None, visible=None, opacity=None, index=None)
remove_layer(path, layer)
duplicate_layer(path, layer, name=None, index=None)
style_layer(path, layer, style)
set_layer_popup(path, layer, fields=None, click=None, title=None,
                title_expression=None, body_expression=None,
                show_feature_id=None, max_width=None, image_height=None,
                tooltip=None, merge=False)
clear_popup(path, layer)
set_layer_metadata(path, layer, title=None, abstract=None, keywords=None,
                   license=None, attribution=None, contact=None, lineage=None,
                   temporal_start=None, temporal_end=None, links=None,
                   merge=True)
classify_layer(path, layer, column, class_count=5, colormap="viridis",
               scheme="equal-interval")
classify_bivariate_layer(path, layer, x_field, y_field, grid_size=3,
                         method="quantile", palette="stevens-pink-blue",
                         x_label=None, y_label=None, missing_color="#cbd5e1")
list_layer_properties(path, layer)
set_layer_filter(path, layer, expression=None)
list_quick_filters(path, layer)
add_quick_filter(path, layer, field, kind, filter_id=None, enabled=None,
                 values=None, include_blank=None, min_value=None,
                 max_value=None, start=None, end=None, date_kind=None,
                 operator=None, text=None, overwrite=False)
set_quick_filters(path, layer, filters)
remove_quick_filter(path, layer, filter_ref)
set_layer_derivation(path, layer, kind=None, tool_id=None, parameters=None,
                     parameter_bindings=None, sql=None, engine="duckdb",
                     upstream_layer_ids=None, parameter_ids=None,
                     model_id=None, output_node_id=None, auto_update=True)
set_floor_picker(path, layer, field="level", level=None, mode=None)
set_labels(path, layer, field=None, expression=None, enabled=None,
           placement=None, size=None, color=None, halo_color=None,
           halo_width=None, min_zoom=None, max_zoom=None,
           allow_overlap=None, anchor=None, options=None)
```

`layer` is a layer id **or** its display name, everywhere.

`style_layer` merges keys into the layer's existing style rather than replacing
it. Common keys: `fillColor`, `fillOpacity`, `strokeColor`, `strokeWidth`,
`strokeOpacity`, `strokeDash`, `strokeBlur`, `circleRadius`, `minZoom`,
`maxZoom`, and for rasters `rasterBrightnessMin` / `rasterBrightnessMax` /
`rasterSaturation` / `rasterContrast` / `rasterHueRotate`. Colors are CSS
strings (`"#3b82f6"`).

`set_layer_popup` chooses what a click (and, with `tooltip`, a hover) shows.
Without it a layer shows its name plus every visible property. Each `fields`
entry is a property name or an object with `field` plus any of `label`, `kind`,
`hover`, `decimals`, `thousands`, `date_format`, `prefix`, `suffix`,
`link_label`, `rank`. `kind` is `auto`, `text`, `number`, `date`, `link` (an
http(s) URL becomes an anchor) or `image` (an http(s) URL or inline base64
raster data URL becomes a thumbnail). `rank` (`highest` or `lowest`, on a
`number` field only) makes the click popup say where the feature's value stands
among the layer's features, such as "12th highest of 67"; it shows on a layer
that holds its features (GeoJSON), not on a tile layer or one that loads only
the features in view. `tooltip` takes the property names to put in the hover
tip; `[]` turns the tip off. `max_width` (288–1200) is how wide the click popup
may draw and `image_height` (40–1200) how tall an `image` field's thumbnail may
draw inside it, both in CSS pixels; a thumbnail keeps its aspect ratio, so raise
`max_width` too for a landscape photo to use the extra height. `merge=True`
edits the existing config in place, so a tooltip can be added without restating
the fields. Run `list_layer_properties` first to get the real column names.

`set_layer_metadata` records a layer's catalog description — what the app's
Metadata dialog edits, exports as a STAC Item, and writes into GeoParquet
exports. It changes nothing about how the layer draws. `contact` is an object
with any of `name`, `email`, `organization`; `license` is an SPDX id
(`CC-BY-4.0`) or free text; `temporal_start`/`temporal_end` are ISO 8601 dates
(`2019-01-01`) or date-times; `links` are URLs or `{href, rel, title}` objects.
A malformed email, date, or URL (or an end before the start) is refused. With
the default `merge=True`, fields you omit keep their values.

`classify_layer` clamps `class_count` to 2–12. `scheme` is `equal-interval`
(even value ranges) or `quantile` (even feature counts per class). It needs an
inlined GeoJSON layer; run `list_layer_properties` first to get the real column
name and a sense of the values.

`set_layer_filter` hides the features that do not match a **boolean** MapLibre
expression, the saved filter the app's Select by Expression → Filter layer
writes: `[">=", ["get", "pop"], 100000]`, or several combined with `all` /
`any`. The data is untouched. Omit `expression` to clear it. An expression that
is not true/false (`["get", "pop"]`) is refused, because the app would drop it
on load.

`add_quick_filter` replaces an existing filter only when `overwrite=True` and
the existing `filter_id` is supplied; omitting `filter_id` generates a new id
and appends another control even for the same field. If an add reply is lost,
call `list_quick_filters` before retrying without an id.

`set_floor_picker` links an indoor layer (rooms with a `level` or `ordinal`
field) to the app's on-map floor picker. `level` picks the floor shown (`"0"`,
`-1`; omit it to keep the floor in view, `mode="all"` for every floor) and `mode="below"` keeps the floors under it, for
a cutaway of a stacked extrusion. The floor is shared by every linked layer.

`set_labels` labels features from a property (`field`) or a text `expression`
(`["concat", ["get", "name"], " (", ["get", "pop"], ")"]`). Settings you omit
keep their current values, so a second call can restyle without restating the
field; `enabled=False` hides the labels and keeps the settings. `placement` is
`point` or `line`; `anchor` is `center`, `top`, `bottom`, `left`, `right` or a
corner such as `top-left`. Rarer settings go in `options` by name: `offset_x`,
`offset_y`, `rotation`, `max_width`, `transform` (`none`, `uppercase`,
`lowercase`), `number_format`, `number_decimals`, `number_locale`, `dedupe`
(`off`, `unique`, `concatenate`), and the data-defined `size_expression`,
`color_expression`, `opacity_expression`, `visibility_expression`,
`priority_expression`.

`options={"one_per_polygon": True}` is the default for point-placed polygon
labels on MapLibre inline GeoJSON. Each feature gets one interior anchor in
its largest polygon part; other renderers, tiled sources, line placement,
and control-painted layers retain their renderer's placement. Filters or
label expressions that read geometry (`geometry-type`, `$type`, `within`,
`distance`) also retain the original geometry and renderer placement.
Derivation falls back above 10,000 polygons or 1,000,000 polygon vertices;
individual searches are bounded and simplify detailed outlines for scoring
while verifying anchors against the original rings. Set `one_per_polygon`
to `False` for the original placement. `live_set_labels` accepts the same
option.

### Plugin state and story maps

```text
set_plugin_state(path, plugin_id, state=None, position=None, activate=True,
                 allow_unknown=False, clear=False)
set_story_map(path, title=None, subtitle=None, byline=None, footer=None,
              theme=None, show_markers=None, marker_color=None, inset=None,
              inset_position=None, hide_chapter_nav=None, start_slide=None,
              end_slide=None)
add_story_chapter(path, title, description="", center=None, zoom=None,
                  pitch=None, bearing=None, image=None, alignment="left",
                  hidden=False, map_animation="flyTo", rotate_animation=False,
                  on_enter=None, on_exit=None, index=None)
remove_story_chapter(path, chapter)
move_story_chapter(path, chapter, index)
```

- `set_plugin_state` stores a plugin's saved settings, the blob the plugin
  reads back when the project opens (the Time Slider's timeline, a grid
  plugin's resolution). `list_catalog` returns the built-in ids as
  `pluginStateIds`; another id needs `allow_unknown=True` and an external
  plugin loaded from a manifest URL. The shape of `state` is the plugin's own,
  so copy it from a project the app saved rather than inventing keys. Omit
  `state` to change only `position` / `activate`; `clear=True` removes the
  stored state. Prefer
  `add_swipe`, `add_legend` and `add_colorbar` for those controls.
- A story map is the scroll-driven narrative presented from Project → Story
  Map. `set_story_map` sets its title block and presentation (`theme` is
  `light` or `dark`; `start_slide` / `end_slide` are `none`, `blank`, `black`,
  `global` or `adjacent`). `add_story_chapter` appends a chapter, or inserts it
  at `index`; a camera value you omit comes from the project's saved view, so
  `set_view` then `add_story_chapter` captures that view. `on_enter` /
  `on_exit` fade layers: `[{"layer": "Cities", "opacity": 1, "duration": 800}]`.
  `chapter` is a chapter id, title, or 0-based index.

### Bookmarks

```text
add_bookmark(path, name, center=None, zoom=None, pitch=None, bearing=None,
             folder=None, visible_layers=None)
remove_bookmark(path, bookmark)
```

- Bookmarks are saved map views in the Bookmarks panel (Controls → Bookmarks),
  stored in the project so they travel with the file. `add_bookmark` appends
  one; a camera value you omit comes from the project's saved view, so
  `set_view` then `add_bookmark` captures that view. `folder` is a folder id or
  name, and a new name creates the folder. `visible_layers` lists the layers
  (ids or names) to show when the bookmark is opened; the others are hidden.
  `bookmark` is a bookmark id, name, or 0-based index. `describe_project` lists
  them.

### Layer groups, dashboards, and print layout

```text
add_layer_group(path, name, layers=None, parent=None, collapsed=False,
                visible=True, opacity=1.0)
set_layer_group(path, layers, group=None)
remove_layer_group(path, group)
add_dashboard_widget(path, layer, widget_type, title=None, options=None)
remove_dashboard_widget(path, widget)
set_dashboard_columns(path, columns)
set_print_layout(path, settings, reset=False)
```

- Layer groups are folders in the Layers panel. A group's `visible` and
  `opacity` apply on top of each member's own. `set_layer_group` with no
  `group` ungroups; `remove_layer_group` keeps the layers.
- Dashboard widgets chart a vector layer's attributes: `widget_type` is
  `histogram`, `scatter`, `bar`, `line`, `box`, `pie`, `indicator`,
  `selector`, or `list`, and `options` carries `field`, `x_field`/`y_field`,
  `category`/`aggregation`/`value_field`, and the type-specific settings.
- `set_print_layout` changes only the `settings` given (`title`,
  `paper_size`, `orientation`, `show_legend`, `table_layer_id`, ...); the
  app fills the rest from its defaults.

### Framing and decoration

```text
set_renderer(path, renderer, pane_id=None)
set_projection(path, projection)
set_map_layout(path, rows, cols, view_kinds=None, sync_view=True)
set_view(path, center=None, zoom=None, bearing=None, pitch=None, bbox=None)
set_basemap(path, basemap)
set_overview_map(path, visible=True, collapsed=None, position=None, width=None,
                 height=None, zoom_offset=None, layers=None, basemap=None)
set_map_legend(path, title=None, position=None, group_by_layer=None,
               visible=None, collapsed=None)
add_legend(path, title=None, legend_dict=None, labels=None, colors=None,
           builtin=None, position="bottom-left", shape="square")
add_colorbar(path, colormap="viridis", vmin=0.0, vmax=1.0, label="", units="",
             colors=None, orientation="vertical", position="bottom-right")
add_swipe(path, left_layers, right_layers, orientation="vertical",
          position=50, control_position="top-right")
```

- `set_renderer`: use `"maplibre"`, `"cesium"`, `"mapbox"` or `"arcgis"`; omit `pane_id` for the primary map. `"mapbox"` needs a Mapbox access token configured in the app's Settings; `"arcgis"` (the ArcGIS Maps SDK for JavaScript, loaded from Esri's CDN) works without a key and uses an ArcGIS API key from Settings for Esri basemap styles.
- `set_map_layout`: rows/cols are integers 1–4. `view_kinds` lists every pane renderer, primary first. Read secondary IDs from the returned `secondaryMapViews` before changing a named pane.
- `set_view`: `zoom` is clamped to 0–24. `bbox` is `[west, south, east, north]`
  and is resolved to a camera approximately — see the SKILL's gotcha list.
- `set_overview_map`: `layers` is `"same"`, `"none"`, or a list of layer ids or
  names; `basemap="same"` follows the project's basemap. Each call shows the map
  unless `visible=False`; other settings left out keep their saved value.
- `set_basemap` takes a named basemap or a MapLibre style JSON URL. An XYZ
  raster basemap (OpenStreetMap, Esri imagery) is **not** a basemap style — add
  it with `add_tile_layer` at `index=0`.
- `set_map_legend`: the app's own legend panel (Controls > Legend). Its rows
  come from each visible layer's symbology, so after `classify_layer` it lists
  the classes with no entries to write. Prefer it to `add_legend` for a styled
  layer; a project has one, and calling it again updates it.
- `add_legend`: hand-written entries. Give it exactly one of `legend_dict` (`{label: color}`),
  `labels` + `colors` (paired lists), or `builtin` (a preset name such as `nlcd`
  or `esa_worldcover`).
- `add_colorbar`: `vmin` must be less than `vmax`. `colors` overrides `colormap`
  with a custom gradient.
- `add_swipe`: `left_layers` / `right_layers` take layer ids or names; the
  string `__basemap__` refers to the basemap.

Positions are `top-left`, `top-right`, `bottom-left`, `bottom-right`.

### Preview

```text
show_map(path)
get_map_preview(path)
save_map_preview_state(preview_id, expected_version, map_view=None, layer_visibility=None)
apply_map_preview_style(preview_id, expected_version, layer_id, style)
approve_map_origin(preview_id, origin)
fetch_map_resource(preview_id, grant, url, offset=None, length=None)
close_map_preview(preview_id)
```

`show_map` renders the project inline in MCP Apps clients. The other preview
tools are app-only plumbing; never call them directly. Opening a preview does
not write the project; `save_map_preview_state` and `apply_map_preview_style`
persist explicit user-triggered camera, layer visibility, or bounded layer
style updates strictly to the preview session's bound file after checking the
on-disk SHA-256 `expected_version`. The preview asks for
consent in one panel listing the project's known origins, with Allow all and
Block all actions. Newly discovered hosts are batched into that panel and still
require approval before the Python MCP server requests public HTTP/S resources.
The destination sees the
server machine's IP, not necessarily the browser's. No external browser
network access or fixed host allowlist is needed; the host must permit
App-to-server tool calls.

The host must also enforce app-only visibility; it is not server-side
authentication. A client ignoring that metadata can expose the redacted
project and approval tools to the model. Server-side grant and public-address
checks still apply.

Consent is not persisted. Preview sessions expire after 30 minutes of
inactivity; successful origin approval and resource authorization refresh the
idle timeout. Origin grants still last five minutes and renew only for
already-approved origins. Closing the preview revokes its grants.
Private/LAN/loopback/link-local destinations,
known credential-like URL parameters, redirects, non-gzip compressed responses
(and any compressed Range response; requests always send `accept-encoding: identity`
and decompress `gzip` only on full responses within the 4 MiB cap), and
resource bodies larger than 4 MiB or slower than 15 seconds are rejected. Use
the direct destination URL for a redirect. Reopen with `show_map` to change
consent or replace an expired session.

Credential detection is name-based and heuristic; do not supply projects with
secrets in custom fields or vendor-specific parameters. The server caps active
previews at 64; closing one frees a slot, and abandoned sessions expire.

### Model Builder and app parameters

```text
list_models(path)
add_model(path, name, steps=None, graph=None, model_id=None, overwrite=False)
remove_model(path, model)
list_app_parameters(path)
add_app_parameter(path, param_id, param_type, label=None, description=None,
                  value=None, default_value=None, min_value=None,
                  max_value=None, step=None, unit=None, options=None,
                  min_date=None, max_date=None, overwrite=False)
set_app_parameters(path, parameters)
remove_app_parameter(path, param_id)
```

- `add_model` saves a reusable Model Builder pipeline (`steps` linear chain and/or
  directed `graph` of `nodes` and `edges`). For input node `layerId` values, an
  exact layer ID takes precedence over a matching layer name even when that name
  uniquely identifies another layer; otherwise a unique layer name is resolved to
  its layer id.
- `add_app_parameter` / `set_app_parameters` author project-level reactive controls
  (`number`, `select`, `boolean`, `date-range`, `aoi`) persisted under `appParameters`.

### Validation, headless rendering, and export

```text
validate_project(path, strict=False, check_files=False)
diff_projects(before_path, after_path, image_before=None, image_after=None,
              tolerance=0.01, channel_threshold=2)
convert_dataset(input_path, output_path, lon_field=None, lat_field=None,
                layer_name=None, overwrite=False)
inspect_dataset(path, layer_name=None, lon_field=None, lat_field=None,
                sample_rows=5)
render_project_image(path, out_path=None, width=800, height=600, bbox=None,
                     fmt=None, overwrite=False)
export_html(path, out_path, title="GeoLibre Map", width="100%", height="800px",
            app_url=None, layout=None, theme=None, overwrite=False)
```

- `validate_project` checks JSON object structure, non-empty layer ids and types
  (not full project schema validation), inline GeoJSON FeatureCollection
  structure, coordinate nesting by geometry type, at least two positions per
  line and four per ring, and finite WGS84 coordinate values (not polygon
  closure or topology), `derivedFrom` lineage edges and cycles (it does not inspect SQL
  layers' `derivation.upstreamLayerIds`, so a passing result does not guarantee
  the full reactive graph is cycle-free), credential leaks, and (with
  `check_files=True`) local source files within the allowed workspace.
- `diff_projects` compares two `.geolibre.json` projects structurally (added,
  removed, and modified layers with feature deltas and changed field names, plus
  top-level project field changes) and optionally compares two rendered PNG
  images within `tolerance`. A pixel counts as changed when any channel differs
  by more than `channel_threshold` (0 to 255, default 2). Pixels that are fully
  transparent in both images count as unchanged, whatever RGB they store.
  Read-only; never exposes raw credential values.
- `convert_dataset` converts a local vector file inside the workspace between
  GeoJSON, NDJSON/GeoJSONL, CSV/TSV, GeoParquet, FlatGeobuf, GeoPackage,
  Shapefile, and KML. Refuses to overwrite an existing destination without
  `overwrite=True`.
- `inspect_dataset` inspects a local vector or raster file inside the workspace
  and returns bounded metadata (format, feature count, CRS, bounds, geometry
  types, field schema, and up to 20 sample property rows for vector files;
  dimensions, bands, dtypes, CRS, bounds, nodata, overviews, and COG status for
  rasters).
- `render_project_image` renders a headless PNG, SVG, or GeoPDF via the pure-Python
  renderer; PNG responses include an inline image block alongside metadata.
  Omitting `out_path` writes the rendered PNG to a temporary file outside the
  workspace, reads it back, and deletes the temporary directory (it does not
  write into the workspace, though it does write a temporary file on disk).
- `export_html` writes a standalone page that embeds the hosted GeoLibre viewer
  and injects the project into it. Credentials are stripped on the way out.
  `app_url` is a trust boundary (see the SKILL).

## Live desktop map

These tools do not take a `path`. They move the map open in GeoLibre Desktop.
`live_status()` first: if `connected` is false, the user turns on
Settings → Startup → "Allow AI agents to drive the map" in GeoLibre Desktop
(or opens Processing → Jupyter Notebook once). A live edit persists only
after the user saves in the app. Layer ids come from `live_list_layers()`, not from a
project file.

```text
live_status()
live_list_layers()
live_get_layer(layer_id)
live_get_view()
live_set_view(lng, lat, zoom=None, bearing=None, pitch=None)
live_fly_to(lng=None, lat=None, zoom=None, bearing=None, pitch=None, duration=None)
live_fit_bounds(bounds)
live_zoom_to_layer(layer_id)
live_set_basemap(basemap)
live_add_geojson(data, name="GeoJSON", style=None)
live_add_tile_layer(url, name="Tile layer", options=None)
live_add_cog(url, name="COG", options=None)
live_add_raster(source, name=None, options=None)
live_add_marker(lng, lat, name="Marker", properties=None, style=None)
live_add_markers(points, name="Markers", style=None)
live_get_layer_features(layer_id)
live_get_selected_features()
live_get_drawn_features()
live_identify(lng, lat, layer_id=None)
live_set_identify(layer_id=None)
live_get_identify()
live_set_control_visible(control, visible=True, options=None)
live_set_visibility(layer_id, visible)
live_set_opacity(layer_id, opacity)
live_set_style(layer_id, style)
live_set_labels(layer_id, field=None, expression=None, enabled=None,
                placement=None, size=None, color=None, halo_color=None,
                halo_width=None, min_zoom=None, max_zoom=None,
                allow_overlap=None, anchor=None, options=None)
live_set_filter(layer_id, expression=None)
live_set_renderer(renderer)
live_remove_layer(layer_id)
live_list_algorithms(query=None)
live_run_algorithm(algorithm_id, parameters=None, timeout_seconds=None)
live_list_whitebox_tools(query=None)
live_run_whitebox_tool(tool_id, parameters=None, timeout_seconds=None)
live_run_model_builder(graph, timeout_seconds=None)
live_to_image(out_path=None, overwrite=False)
live_list_plugins()
live_set_plugin_active(plugin_id, active)
live_call_plugin_tool(plugin_id, tool, arguments=None)
```

Processing runs in the app, so it is live-only: there is no file tool for it.
`live_list_algorithms` and `live_list_whitebox_tools` return each tool's `id`
and `parameters`; `live_run_algorithm` and `live_run_whitebox_tool` run one on
the open map, add its result layers, and return their ids.
`live_run_model_builder` executes a serialized Model Builder graph (`nodes` and
`edges`) in one call. Layer parameters take ids from `live_list_layers()`.
A run waits up to 30 minutes for its result (an hour for Model Builder);
`timeout_seconds` changes that. A run that outlasts the wait keeps going in
the app and the call reports that it did not finish, so check
`live_list_layers()` before running it again.

`live_get_layer_features`, `live_get_selected_features`, and
`live_get_drawn_features` read GeoJSON features from the live store (including
user sketches in the Geo Editor); `live_identify` queries rendered features at
`(lng, lat)`. `live_to_image` captures the current viewport as a PNG data URL
or writes a `.png` inside the workspace.

`live_list_plugins` lists installed plugins, whether each is on, and the
assistant tools of the active ones (the plugin's own tool name, description,
input schema). `live_set_plugin_active` turns a plugin on or off, as the
Plugins menu does; only plugins that declare assistant tools, and the change
is saved with the project. `live_call_plugin_tool` runs one of an active
plugin's tools with arguments that match its input schema and returns
`{pluginId, tool, result}`, where `result` is the JSON the tool returned (a
bare number, boolean or null comes back as a string). Cancelling the call asks
the app to stop the tool; this is best effort, since the request must reach
the app within three seconds and the plugin must honour it. These three answer
only while Settings → Startup → "Allow AI agents to drive the map" is on: the
Jupyter Notebook relay does not carry them.

`live_set_basemap` takes a catalog name (`liberty`, `bright`, `positron`,
`dark`, `fiord`) or an `http(s)` style URL. `live_add_geojson` confines a
local path to the workspace, the same way `add_geojson_layer` does.

## Tool hints

Every tool sends MCP tool annotations, so a client knows what a call does
before running it. A client may run read tools without asking and stop for
the user's approval before a destructive one. Each tool is one of four kinds:

- **Read** tools change nothing: `describe_project`, `validate_project`,
  `diff_projects`, `inspect_dataset`, `show_map`, and the `list_*`, `get_*`,
  `live_list_*`, and `live_get_*` tools.
- **Add** tools add something and leave the rest alone, so the same call again
  adds a second copy: the `add_*_layer` tools, `add_vector_file`,
  `duplicate_layer`, `add_legend`, and the `live_add_*` and `live_run_*` tools.
- **Update** tools set or reset display settings in place; most are
  idempotent (`set_view`, `set_basemap`, `style_layer`, `live_set_view`,
  `live_set_style`, `live_set_visibility`), except `update_layer` and
  `move_story_chapter`, which set `idempotentHint` to false.
- **Destructive** tools can delete something, replace stored content,
  overwrite a file, or run plugin code: the `remove_*` tools,
  `live_remove_layer`, `set_plugin_state`, `set_app_parameters`,
  `set_quick_filters`, `set_layer_derivation`, every tool that takes
  `overwrite=True`, `live_set_plugin_active`, and `live_call_plugin_tool`.

When an add call times out or its reply is lost, check the current state
before running it again: `live_list_layers()` for the live map,
`describe_project()` for project layers and controls, or the project file
itself for fields `describe_project()` omits (such as `storymap.chapters` for
`add_story_chapter` and top-level `widgets` for `add_dashboard_widget`). A
timed-out `live_run_*` call (`live_run_algorithm`, `live_run_whitebox_tool`,
`live_run_model_builder`) can still be running in the app even if no output
layer appears in `live_list_layers()` yet, so check for completion in the app
before retrying to avoid starting a second run. Check `describe_project()`
before repeating `update_layer` (renaming by display name can match another
layer case-insensitively on a retry), and inspect `storymap.chapters` in the
project file before repeating `move_story_chapter` (by index, a retry moves
whichever chapter is there next). A removal finds its target by id, name, or
index when it runs, so the same call again can remove the next match: check
the target state the same way before repeating one. Before a destructive call,
tell the user
what it will replace, and prefer the form that keeps data: a new path rather
than `overwrite=True`, `merge=True` (the default) on `set_layer_metadata`, and
`only_unclassified=True` (the default) on `prelabel_point_cloud`.

Tools marked open-world reach the network while they run. The other tools that
take a URL only store it, so a call that succeeds has not checked the URL: the
app loads it when the project opens.

## Workspace rules

- Writes are limited to `.json` (projects), `.html`/`.htm` (exports), `.png`
  (live map captures), `.png`/`.svg`/`.pdf` (headless renders), `.las`/`.laz`
  (labeled point clouds), and supported vector formats for `convert_dataset`
  (`.geojson`, `.ndjson`, `.geojsonl`, `.csv`, `.tsv`, `.parquet`,
  `.geoparquet`, `.fgb`, `.gpkg`, `.shp`, `.kml`). A bare `.json` with no name is refused.
- Existing files are never replaced without `overwrite=True`.
- A tool that edits an existing project first checks the file really is one.
- Reads are capped at 256 MB per project file.
- Remote fetches refuse hosts resolving to private, loopback, or link-local
  addresses, on every redirect hop.

## When a call fails

| Error | What to do |
| --- | --- |
| Path outside the workspace roots | Write inside a root, or ask the user to add one with `--root`. |
| File already exists | Pass `overwrite=True` — but only if replacing it is what the user wants. |
| Unknown basemap / colormap / legend preset | Call `list_catalog` and use a real name. |
| Layer not found | `describe_project` for the current names and ids. |
| "not a GeoLibre project" | The target is some other JSON. Pick a different path. |
| `classify_layer` reports no attribute data | The layer is not an inlined GeoJSON one. Re-add it with `add_geojson_layer`. |
