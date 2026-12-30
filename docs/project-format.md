# GeoLibre Project Format

Projects are saved as **`.geolibre`** files. GeoLibre continues to open the
earlier **`.geolibre.json`** name, but the single extension lets desktop
installers associate projects with GeoLibre without taking ownership of every
JSON file on the system.

## Desktop file opening

Desktop installers register `.geolibre` as a GeoLibre Project document. Opening
one from the file manager launches GeoLibre, or brings the existing GeoLibre
window forward, and loads the project. The desktop executable also accepts both
supported names on the command line:

```text
geolibre-desktop /path/to/watershed.geolibre
geolibre-desktop /path/to/legacy.geolibre.json
```

Operating systems see only `.json` at the end of a `.geolibre.json` name. Those
legacy files continue to open from inside GeoLibre and from the command line,
but renaming one to `.geolibre` is required for file-manager association. The
file contents do not change.

## Schema

| Field                  | Type           | Description                                                                                                                                                                                                                                                                                                            |
| ---------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`              | string         | Format version: the app and the Python package write `0.2.0`; files from the May 2026 MVP carry `0.1.0` (or none) and are stamped `0.2.0` when the desktop opens them                                                                                                                                                                                                                               |
| `name`                 | string         | Project display name                                                                                                                                                                                                                                                                                                   |
| `mapView`              | object         | `center`, `zoom`, `bearing`, `pitch`, optional `bbox`                                                                                                                                                                                                                                                                  |
| `basemapStyleUrl`      | string         | MapLibre style JSON URL, or an empty string for a blank background                                                                                                                                                                                                                                                     |
| `basemapVisible`       | boolean        | Whether the Background layer is visible                                                                                                                                                                                                                                                                                |
| `basemapOpacity`       | number         | Background layer opacity from `0` to `1`                                                                                                                                                                                                                                                                               |
| `blankBackgroundColor` | string \| null | Optional custom colour for the Blank background; `null` uses the theme default                                                                                                                                                                                                                                         |
| `basemapLabelLanguage` | string         | Optional language of the basemap's place labels: `"style"` keeps the style's labels, or a BCP-47 tag such as `"it"`; omitted when it follows the interface language (`"auto"`)                                                                                                                                         |
| `layers`               | array          | Layer definitions (see below)                                                                                                                                                                                                                                                                                          |
| `selectedLayerId`      | string \| null | Optional layer selected in the Layers panel when the project was saved; `null` restores no active layer                                                                                                                                                                                                                |
| `layerGroups`          | array          | Optional Layers-panel folders (`id`, `name`, `parentId`, `collapsed`, `visible`, `opacity`); omitted when empty                                                                                                                                                                                                        |
| `styles`               | object         | Map of layer id → `LayerStyle`                                                                                                                                                                                                                                                                                         |
| `preferences`          | object         | Project map preferences, environment variables, and geocoding settings (see [Credential redaction](#credential-redaction))                                                                                                                                                                                             |
| `plugins`              | object         | Optional external plugin manifest URLs, active plugin IDs, plugin map-control positions, and plugin settings                                                                                                                                                                                                           |
| `legend`               | object         | Optional Print Layout legend customizations (title, grouping, ordering, per-item rename/hide)                                                                                                                                                                                                                          |
| `printLayout`          | object         | Optional Print Layout composer settings (title, page size, orientation, blocks, atlas); omitted when default                                                                                                                                                                                                           |
| `storymap`             | object         | Optional scroll-driven story map (chapters and presentation settings); omitted when there are no chapters                                                                                                                                                                                                              |
| `models`               | array          | Optional saved processing models (Model Builder pipelines)                                                                                                                                                                                                                                                             |
| `processingHistory`    | array          | Optional record of processing tool runs (Processing History)                                                                                                                                                                                                                                                           |
| `obia`                 | object         | Optional Object-Based Analysis workbench state: settings, classes, and run provenance (see [Object-Based Analysis](user-guide/obia.md#saving-and-provenance)); omitted until the workbench is used                                                                                                                     |
| `widgets`              | array          | Optional Dashboard panel chart widgets (see below); omitted when there are none                                                                                                                                                                                                                                        |
| `appParameters`        | array          | Optional project-level reactive controls (`number`, `select`, `boolean`, `date-range`, `aoi`) driving derived layers in both authoring and `layout=viewer` modes; omitted when empty                                                                                                                                   |
| `dashboardColumns`     | number         | Optional Dashboard widget-grid column count (1-6, default 2); omitted when default                                                                                                                                                                                                                                     |
| `mapLayout`            | object         | Optional multi-map grid (`rows`, `cols`, `syncView`, optional `syncLayers`, optional `emptyCells`: how many of the last cells have no pane); omitted for a single map                                                                                                                                                  |
| `secondaryMapViews`    | array          | Optional panes past the primary one, each with its own camera, `layerVisibility`, optional `layerStyles` (`opacity`, `fillColor`, `strokeColor`), and optional `layerFilters` (layer id → [quick filters](#layer-object) that pane applies on top of the layer's own, as small multiples do); omitted for a single map |
| `primaryMapLabel`      | string         | Optional label for the primary pane of a multi-map grid                                                                                                                                                                                                                                                                |
| `overviewMap`          | object         | Optional on-map overview / minimap config (`visible`, `collapsed`, `position`, `width`, `height`, `zoomOffset`, `datasetMode`, `layerIds`, optional `basemapStyleUrl`); omitted when default                                                                                                                           |
| `bookmarks`            | array          | Optional saved map views from the Bookmarks panel (see below); omitted when there are none                                                                                                                                                                                                                             |
| `bookmarkGroups`       | array          | Optional folders the bookmarks are organized into; omitted when there are none                                                                                                                                                                                                                                         |
| `styleLibrary`         | array          | Optional project-scoped Style Manager entries (name, tags, kind, `LayerStyle` subset); omitted when empty                                                                                                                                                                                                              |
| `primaryRenderer`      | string         | Optional engine for the primary map area: `"maplibre"` (2D, the default), `"mapbox"` (Mapbox GL JS), `"arcgis"` (ArcGIS Maps SDK for JavaScript) or `"cesium"` (3D globe); omitted when default                                                                                                                        |
| `comments`             | array          | Optional review comments anchored to map points or features, with replies                                                                                                                                                                                                                                              |
| `interaction`          | object         | Optional startup Identify target and control visibility (see below); omitted by default                                                                                                                                                                                                                                |
| `metadata`             | object         | Free-form project metadata                                                                                                                                                                                                                                                                                             |

`basemapLabelLanguage` applies to vector basemaps drawn by MapLibre. Symbol
layers whose label reads an OpenStreetMap name field (`name`, `name_en`,
`name:latin`…) show the name in the chosen language (`name:<lang>` or
`name_<lang>`) where the feature has one, and keep the style's label otherwise.

Native offline basemaps can use `geolibre://offline-basemap/pkg-<id>/<flavor>`
instead of a remote style URL. The native package catalog restores these
addresses before rendering the project. They identify a package on this device;
exporting a project does not bundle the archive or make that identity portable.
See [Native offline basemap packages](native-offline-packages.md).

The map's 3D look is part of the project. `mapView.pitch` and `mapView.bearing`
hold the camera tilt and rotation, and `preferences.map` holds the terrain:
`terrainEnabled` (3D terrain on or off), `terrainExaggeration` (vertical
exaggeration; omitted for the default of 1) and `terrainSource` (the HTTP(S) URL
of a Cloud Optimized GeoTIFF DEM; omitted for the built-in global terrain). A DEM
opened from a local file has no URL, so it is not saved. Like other URLs in a project,
`terrainSource` passes through [credential redaction](#credential-redaction), so
a presigned or keyed DEM URL loses its signature and needs re-signing to load
again. `terrainFillOutside` says whether that DEM is surrounded by the global
terrain instead of a flat 0 m plain; omitted, it is on for a URL DEM and off for
a local file. `terrainIonAssetId`
picks a Cesium Ion terrain asset for the globe.

GeoEditor form settings are stored in optional `preferences.map.geoEditor`.
`showAfterDraw` controls automatic opening of feature properties, and `fields`
lists each property's `name`, optional `label`, input `type` (`string`, `number`,
`boolean`, `color`, `date`, or `textarea`), and `geometry` (`all`, `polygon`,
`line`, or `point`). Missing settings retain the default polygon height form.

## Local file references (desktop)

Layers that read a file on disk record its absolute path (`sourcePath`,
`metadata.localFilePath`, or a local protocol URL such as
`geolibre-mbtiles://…`). When the desktop app saves a project to a local path,
it also writes a top-level `localReferences` block that lists each of those
files relative to the project file:

```json
"localReferences": {
  "version": 1,
  "projectDir": "/gis/site",
  "entries": [
    { "path": "/gis/site/data/roads.geojson", "relative": "data/roads.geojson" },
    { "path": "/gis/shared/dem.tif", "relative": "../shared/dem.tif" }
  ]
}
```

On open, a file that no longer exists at its absolute path is looked for at
its relative location, so a project folder that was moved, renamed, copied to
another machine or restored from a backup reopens without a prompt (the layer
records are repointed in memory and the next save writes the new absolute
paths). Files found at neither place stay in the project and the app offers a
**Locate folder…** prompt that searches the chosen folder for them. The block
is advisory: the absolute paths remain the layers' own references, older
GeoLibre builds ignore the block, and the browser build neither writes nor
reads it. Files on another drive than the project (Windows) have no relative
form and are left out.

## Plugin state

```json
{
  "manifestUrls": ["https://example.com/plugins/example-plugin/plugin.json"],
  "activePluginIds": ["maplibre-layer-control", "maplibre-gl-swipe"],
  "mapControlPositions": {
    "maplibre-layer-control": "top-right",
    "maplibre-gl-swipe": "top-left"
  },
  "settings": {
    "maplibre-gl-swipe": {
      "orientation": "vertical",
      "position": 50,
      "collapsed": false,
      "active": true,
      "leftLayers": ["layer-a"],
      "rightLayers": ["layer-b"]
    }
  }
}
```

Projects without a `plugins` section open with the built-in default plugin state.

## Legend

The Print Layout legend is always derived from the visible layers' symbology; the
`legend` object stores only the user's edits layered on top, so customizations
survive layer additions and removals.

```json
{
  "title": "Legend",
  "groupByLayer": true,
  "order": ["layer-b", "layer-a"],
  "overrides": {
    "layer-a": { "label": "Roads" },
    "layer-b::0": { "label": "Low" },
    "layer-b::1": { "hidden": true }
  }
}
```

- `title` — heading drawn above the legend entries.
- `groupByLayer` — when `true`, graduated/categorized classes are grouped under a
  per-layer heading; when `false`, classes are listed flat.
- `order` — top-level entry order by layer id (top-first); layers not listed keep
  their default order after the listed ones.
- `overrides` — per-item `label` and `hidden` edits keyed by a stable item key: a
  layer id for a whole entry, or `${layerId}::${index}` for an individual class
  within a graduated/categorized entry.

Projects without a `legend` section open with the default legend (auto-generated
from the layers, titled "Legend").

## Print layout

The Print Layout composer (Project -> Print Layout) belongs to the project, so
the page it composes reopens as it was saved. The section is written only once
a setting differs from the defaults, so a project that never opened the composer
carries no `printLayout` key.

```json
{
  "title": "Dentists by region",
  "subtitle": "2026",
  "paperSize": "a3",
  "orientation": "portrait",
  "pageMargin": "normal",
  "showLegend": true,
  "showScaleBar": true,
  "showNorthArrow": true,
  "showDataTable": true,
  "tableLayerId": "layer-a",
  "tableColumns": ["name", "count"],
  "atlasEnabled": false
}
```

- Title block: `title`, `subtitle`, `titlePlacement`, `titleAlign`. A blank
  `title` follows the project name rather than freezing a copy of it.
- Page: `paperSize` (`a4`, `a3`, `a5`, `letter`, `legal`, `tabloid`,
  `halfletter`, `fullhd`, `hd`, `uhd4k`, `square`, `custom`), `orientation`,
  `customWidth` / `customHeight` / `customUnit` for `custom`, `pageMargin`,
  `pageBackground`, `panelTheme` (`light` or `dark`), `exportDpi` (`72`, `150`
  or `300`; the resolution PNG and PDF exports render a paper page at), and the
  page/map frame colours.
- Elements: the `show*` toggles for legend, scale bar, north arrow, footer,
  date, attribution, colorbar, custom legend and info block, with their
  per-element settings.
- Data blocks: `tableLayerId` / `chartLayerId` name a project layer; a block
  whose layer is missing from the project opens cleared rather than blank.
- Atlas: `atlasEnabled` plus the coverage layer, extent mode, sorting, filter
  and filename pattern for the map series, and `atlasBooklet` (`none`, or the
  edge a booklet PDF is bound on: `left` or `right`).
- Overview map: `showInset`, `insetBasemap` (`positron`, `liberty`, `bright`,
  `dark`, `fiord` or `osm`), `insetZoomOffset` (zoom levels out from the main
  frame's extent, `-12` to `0`), `insetExtentColor`, and `insetBox` (see
  below; `null` keeps the automatic lower-left corner).
- Coordinate grid: `showGrid`, `gridType` (`dms`, `decimal`, `utm` or `mgrs`),
  `gridInterval` (degrees, or meters for UTM/MGRS; `0` is automatic),
  `gridFontSize` (points) and `gridLines`.
- Arrangement: `mapFrameBox` and `insetBox` place the map frames as
  `{ "x", "y", "w", "h" }` fractions of the page width and height;
  `elementOffsets` moves the `title`, `legend`, `scaleBar`, `northArrow` and
  `footer` from their automatic positions as `{ "dx", "dy", "scale" }` (page
  fractions plus a uniform scale). A missing or `null` value keeps the
  automatic layout, so a project saved before these fields opens unchanged.

```json
{
  "showGrid": true,
  "gridType": "utm",
  "gridInterval": 0,
  "showInset": true,
  "insetBox": { "x": 0.72, "y": 0.62, "w": 0.22, "h": 0.25 },
  "mapFrameBox": { "x": 0.05, "y": 0.12, "w": 0.9, "h": 0.8 },
  "elementOffsets": { "legend": { "dx": 0.02, "dy": 0.04, "scale": 1.2 } }
}
```

Unknown or malformed values fall back to the default for that field, so a
hand-edited file never leaves the composer in an unusable state. Per-session
state (the captured map image, the current atlas page, the dialog's panel
widths) is deliberately not stored.

## Story map

A story map turns the project into a chapter-based narrative. Each chapter
captures a camera view plus text, and can fade project layers in or out on
enter/exit. The section is omitted entirely when the project has no chapters.

```json
{
  "title": "A Tour of Three Cities",
  "subtitle": "Built with GeoLibre",
  "byline": "By the GeoLibre team",
  "footer": "Source: OpenStreetMap",
  "theme": "dark",
  "showMarkers": true,
  "markerColor": "#3fb1ce",
  "inset": false,
  "insetPosition": "bottom-right",
  "chapters": [
    {
      "id": "intro",
      "title": "San Francisco",
      "description": "A hilly city on the tip of a peninsula. <em>HTML allowed.</em>",
      "image": "https://example.com/sf.jpg",
      "alignment": "left",
      "hidden": false,
      "location": { "center": [-122.4194, 37.7749], "zoom": 11, "pitch": 45, "bearing": 0 },
      "mapAnimation": "flyTo",
      "rotateAnimation": false,
      "durationSeconds": 15,
      "onChapterEnter": [{ "layerId": "layer-a", "opacity": 1, "duration": 2000 }],
      "onChapterExit": [{ "layerId": "layer-a", "opacity": 0 }]
    }
  ]
}
```

`alignment` is one of `left`, `center`, `right`, `full`; `mapAnimation` is
`flyTo`, `easeTo`, or `jumpTo`. Layer opacity changes reference project layer
ids, and their `opacity` replaces the layer's own `opacity` while the chapter
is active; the layer's style (such as `fillOpacity`) still applies. Build and
present story maps from **Project → Story Map**, or export a self-contained
HTML page for static hosting.

`durationSeconds` is an optional chapter dwell time for in-app autoplay. The
countdown starts after the camera reaches the chapter view. Omitted or invalid
values use 15 seconds; finite values are clamped to 1–3600 seconds. Existing
projects and story JSON/CSV files without this field remain valid. This field
does not change the standalone HTML export's scroll-driven playback.

## Dashboard widgets

```json
{
  "widgets": [
    { "id": "w1", "layerId": "layer-a", "type": "histogram", "field": "pop", "bins": 12 },
    {
      "id": "w2",
      "layerId": "layer-a",
      "type": "bar",
      "category": "kind",
      "aggregation": "sum",
      "valueField": "pop",
      "title": "Population by kind"
    }
  ]
}
```

Each widget binds a chart to a layer's attributes. `type` is one of `histogram`,
`scatter`, `bar`, `line`, `box`, `pie`, `indicator`, `selector`, or `list`.
Which other keys apply depends on the type: `field` (histogram/line/box, and
indicator unless it counts), `xField`/`yField` (scatter), `category` +
`aggregation` + `valueField` (bar/pie), `bins` (histogram),
`indicatorAggregation` (`count`/`sum`/`mean`/`min`/`max`/`median`) + `prefix` +
`suffix` (indicator), `category` + `multiple` (selector), and `listFields` +
`sortBy` + `sortDir` + `limit` (list). Bar `aggregation` is
`count`/`sum`/`mean`; pie is `count`/`sum` only. `title` is an optional label and
`color` an optional hex (`#rgb`/`#rrggbb`) for the chart's marks (the series
color for single-series charts; the base of a monochromatic ramp for bar/pie).
Unused keys are ignored. The Dashboard panel (Tools → Dashboard, or the
**Dashboard** button in the attribute table) also stores `dashboardColumns`, the
widget-grid column count (1-6, default 2), at the top level of the project.
Charts read from GeoJSON-backed vector layers and DuckDB query layers; widgets
bound to a missing or non-attribute layer are shown as empty.

## Bookmarks

```json
{
  "bookmarkGroups": [{ "id": "hoods", "name": "Neighborhoods", "collapsed": false }],
  "bookmarks": [
    {
      "id": "downtown",
      "name": "Downtown",
      "lng": -83.92,
      "lat": 35.96,
      "zoom": 14,
      "pitch": 30,
      "bearing": 340,
      "createdAt": 1700000000000,
      "groupId": "hoods",
      "extra": { "visibleLayerIds": ["cities"] }
    }
  ]
}
```

Saved views from the Bookmarks panel (Controls → Bookmark), in panel order.
`lng`/`lat` (-180..180 / -90..90), `zoom` (0-24), `pitch` (0-85) and `bearing`
(wrapped into 0-360) are the camera; `createdAt` is milliseconds since the
epoch. `groupId` files a bookmark in one of `bookmarkGroups` (folders do not
nest); a `groupId` that names no folder is dropped on load. `extra` is state
captured with the view: `visibleLayerIds` lists the layers to show when the
bookmark is opened, and the others are hidden. Bookmarks with a missing or
out-of-range camera, or a duplicate `id`, are dropped on load. Before these
fields existed, bookmarks lived only in the browser's local storage.

## Interaction

```json
{
  "interaction": {
    "identify": ["layer-a", "layer-b"],
    "controls": { "search": true, "globe": false }
  }
}
```

Applied when the project opens, so a map shared from a notebook starts the way
it was set up there. The Python package writes it from `Map.set_identify` and
`Map.show_control` / `Map.hide_control` in `save_project`, `to_project` and
`to_html`. `identify` is a layer id, `"all"` for every visible queryable layer,
a list of layer ids to identify only those, or `null` for off; ids that name no
layer are skipped. `controls` maps a toolbar panel (`bookmark`, `search`,
`measure`, `minimap`, `print`) or built-in map control (`navigation`,
`fullscreen`, `compass`, `geolocate`, `globe`, `scale`, `attribution`, `logo`)
to whether it starts shown; other names are ignored. `measure` and `minimap`
also accept an object with a boolean `visible` and the control's options:

```json
{
  "controls": {
    "measure": { "visible": true, "collapsed": true, "distanceUnit": "feet", "areaUnit": "acres" },
    "minimap": { "visible": true, "collapsed": true }
  }
}
```

`collapsed: true` opens only the control's on-map button, so a shared map does
not start with the Measure panel over it and its tool armed. Measure's
`distanceUnit` and `areaUnit` take the values listed in
[Built-in control panels](plugin-api.md#built-in-control-panels); Minimap also
takes `zoomOffset`, `width` and `height`. A plain `true` opens the control
expanded, as the Controls menu does. The app writes the block
back unchanged when it saves the project; turning Identify or a control on or
off in the app does not edit it.

## Layer object

```json
{
  "id": "uuid",
  "name": "My Layer",
  "type": "geojson",
  "source": { "type": "geojson" },
  "visible": true,
  "opacity": 1,
  "style": {
    "minZoom": 0,
    "maxZoom": 24,
    "fillColor": "#3b82f6",
    "strokeColor": "#1e40af",
    "strokeWidth": 2,
    "strokeWidthUnit": "pixels",
    "strokeOpacity": 1,
    "strokeDash": [],
    "strokeBlur": 0,
    "fillOpacity": 0.6,
    "circleRadius": 6,
    "rasterBrightnessMin": 0,
    "rasterBrightnessMax": 1,
    "rasterSaturation": 0,
    "rasterContrast": 0,
    "rasterHueRotate": 0
  },
  "metadata": {},
  "geojson": { "type": "FeatureCollection", "features": [] },
  "sourcePath": "/path/to/file.geojson",
  "editorTracking": {
    "enabled": false,
    "createdByField": "created_by",
    "createdAtField": "created_at",
    "editedByField": "edited_by",
    "editedAtField": "edited_at"
  },
  "capabilities": {
    "query": true,
    "create": true,
    "update": true,
    "delete": true,
    "export": true
  }
}
```

A `geojson` layer renders from its inline `geojson` FeatureCollection. A layer
may instead reference its data by URL and leave `geojson` out:

```json
{
  "id": "fields",
  "name": "Field boundaries",
  "type": "geojson",
  "source": { "type": "geojson", "data": "https://example.com/fields.geojson" },
  "visible": true,
  "opacity": 1,
  "style": { "fillColor": "#3b82f6" }
}
```

When the project opens, GeoLibre fetches `source.data` (or, failing that,
`source.url`) and draws the result. The reference must be an absolute
http(s) URL or a root-relative path (`/data/fields.geojson`, resolved against
the page the app is served from; the desktop app accepts absolute URLs only,
since a leading `/` is a filesystem path there), and the server must allow
CORS for a cross-origin URL. Opening such a project contacts every host it
names, as tile and service layers already do. A layer whose data cannot be
fetched, or whose reference is in neither form, stays in the project, empty,
with a warning. Saving the project keeps the URL reference rather than
embedding the downloaded features, unless they were edited in the app, in
which case the edited features are embedded. Joined and virtual columns do not
count as edits: they are derived again when the project opens. Autosave, Project
History and collaboration snapshots keep the reference the same way, and fetch
the data again when they are restored. Share and the standalone HTML export,
which must work on their own, embed the downloaded features. When a layer has
both an inline `geojson` and a URL, the inline copy is drawn and the URL is not
fetched.

A layer can carry an optional `beforeId`: the id of a style layer to draw it
below, intended for basemap style layers such as `"highway_minor"` to keep
roads and labels above your data. When placing a GeoLibre layer, GeoLibre first
looks for the lowest style layer in the map belonging to any GeoLibre layer
above it in project order; if one exists, the layer is anchored directly
beneath it and its own `beforeId` is ignored. Only when no layer above it has a
style layer in the map (for example, the topmost layer, or a lower layer when
every layer above it is an empty GeoJSON layer or deck.gl-only layer) does
GeoLibre consult that layer's `beforeId`. In that case, if `beforeId` names an
existing style layer in the current map style (other than the layer's own style
layers), the layer is inserted beneath it; otherwise it is placed without an
anchor at the top of the style (above the basemap). To slide the whole GeoLibre
stack under a basemap layer reliably, set `beforeId` to a basemap layer id on
the topmost layer that creates a style layer (or set the same basemap id on
every layer; pointing `beforeId` at another GeoLibre layer's style layer is
accepted by the low-level lookup in hand-authored projects, though the UI uses
layer reordering for that and referencing a lower GeoLibre layer breaks project
order).

A layer can define an optional `capabilities` set (`query`, `create`, `update`,
`delete`, `export`) to explicitly declare allowed user and session actions. Each
flag gates only the actions it names: `query` the identify/attribute-table and
feature-selection paths, `create`/`update`/`delete` the feature writes, and
`export` the paths that copy the layer's data out (Export, Save to Layer
Library, Export selection). Renaming a layer or removing it from the project is
not a feature edit and stays available. Omitted capabilities default to the
behavior inferred from the layer's source kind. When `export` is `false`,
project sharing/publishing strips embedded GeoJSON for that layer.

`export: false` strips the feature data the project file itself carries — the
layer's inline `geojson` and its `metadata.embeddedGeoJSON` snapshot. It does
not remove the layer's `source` or `connection`, so a layer that fetches its
data live (WFS, ArcGIS FeatureServer, a remote GeoJSON or tile URL) is still
shared with a reachable URL and re-fetches the same data when the project is
opened. For that class of layer the flag hides the copy in the file, not the
data itself.

A raster opened from a local GeoTIFF has no URL to reload from. When the user
chooses to embed it, a file save stores the whole file, unchanged, as a base64
string in the layer's `metadata.embeddedGeoTiff`. `metadata.rasterSource` is
`"file"` for these layers, and `sourcePath` holds the original file name. On
open the app decodes the string and restores the raster with its saved settings.

- The embedded GeoTIFFs of one project may total 64 MiB before encoding. They
  count in layer order, and a layer past the limit opens without its data.
- A value that is not valid base64, or does not start with a TIFF or BigTIFF
  header, is ignored and reported like any local raster that cannot be reopened.
- The key is optional. Older versions of the app and other readers can ignore
  it: the layer then behaves as a local raster whose file is missing.
- A project opened from a URL may be at most 25 MiB, so one with larger embedded
  rasters has to be opened as a file.
- Shared projects, collaboration sessions, HTML exports made in the app,
  templates, offline packages and Layer Library entries never carry it. An
  embedding page (including the Jupyter widget) gets back only the embedded
  rasters that it supplied itself. A project file sent directly does, so
  opening one hands its bytes to the same decoder that reads remote COGs.

`capabilities` describes the layer, and the app enforces it in the UI; it is not
an access-control mechanism on its own. For PostGIS tables served through the
sidecar, `capabilities.view` can reference a server-stored **saved view
definition** (see [Server API: Saved view definitions](server-api.md#saved-view-definitions-sidecar-postgis)).
When loaded through a saved view, the sidecar enforces the view's attribute
predicate, spatial filter, field allowlist, own-features-only rule, caller
authorization (`allowed_roles` / `allowed_users`), and capability limits on both
reads and writes, and returns non-authoritative display metadata in
`layer.savedView` (`name`, `label`, `filterSummary`, `ownFeaturesOnly`,
`fields`, `capabilities`, `enforcedServerSide: true`) so the UI can describe the
active restriction honestly. Editing `layer.savedView` or widening
`layer.capabilities` in the project file never widens enforcement for that saved
view, and `savedView` is stripped from client-resident layers (local files,
embedded GeoJSON, COG, PMTiles, Martin vector tiles) where a runtime view
predicate cannot be enforced. Because `capabilities.view` is supplied in the
request, preventing a recipient from removing the view or switching to a broader
view on the same table requires server-side enforcement: enable
`require_view` / `require_view_for_tables` (or `GEOLIBRE_POSTGIS_REQUIRE_VIEW=1`),
restrict broader views with `allowed_roles` / `allowed_users` alongside caller
authentication, and use database roles/grants whenever a user holds a direct
libpq DSN (the sidecar accepts the connection string from the client and holds
no database credentials of its own).

For WFS GetFeature, GeoJSON URL, and delimited text URL layers,
`metadata.refresh` can persist an optional auto-refresh interval. `intervalMs`
can be any positive interval in milliseconds:

```json
{
  "metadata": {
    "refresh": { "enabled": true, "intervalMs": 60000 }
  }
}
```

Manual refresh uses the same saved source URL without requiring this metadata.

Reloadable layers also persist a top-level `connection` record, which is the
primary source of truth for the refresh cadence and carries the durable
synchronization status shown in the Layers panel. `metadata.refresh` is kept as
a legacy fallback for projects saved before `connection` existed.

Reactive derived layers may also persist a `derivation` record (`vector-tool`,
`sql-query`, or `model-graph`, with optional `autoUpdate`). `vector-tool` and
`model-graph` derivations use `parameterBindings` to bind tool inputs to
`appParameters` controls, while `sql-query` derivations interpolate `{{id}}`
placeholders directly in `sql` (with optional `parameterIds` for dependency
tracking):

```json
{
  "connection": {
    "layerId": "layer-1",
    "interval": 60,
    "lastSyncedAt": "2026-08-01T14:20:00.000Z",
    "lastError": null,
    "onFailure": "keep-last"
  }
}
```

`interval` is the automatic refresh cadence in **seconds**, or `null` for
manual synchronization only. `lastSyncedAt` records the most recent successful
synchronization and `lastError` the most recent failure (cleared on the next
success). `onFailure` decides whether a failed synchronization retains the last
good data (`"keep-last"`, the default) or discards it (`"clear"`).

SQL Server layers may also carry top-level `mssqlWritebackPending: true` when
a write committed but its reread failed, or the write outcome could not be
confirmed. This flag survives project save/load and blocks another Save Edits
until a successful manual Refresh restores generated keys and the read baseline.
Recovery failure preserves the layer's features even with `onFailure: "clear"`.
Successful recovery removes the flag; the prior baseline metadata remains
unchanged until that read succeeds.

For local-file vector layers on the desktop app, `metadata.watch` can persist a
"watch this file for changes" toggle. When enabled, the desktop app registers a
filesystem watcher that reloads the layer's features from `sourcePath` whenever
the file changes on disk:

```json
{
  "metadata": {
    "watch": { "enabled": true }
  }
}
```

The key is omitted when watching is off, and it has no effect off the desktop
host (the browser cannot watch a local filesystem path).

A layer of wind arrows from the Dynamical plugin is a `geojson` point layer.
`metadata.dynamicalArrows` says which wind its arrows show:

```json
{
  "metadata": {
    "viewportLoading": true,
    "bounds": [-180, -90, 180, 90],
    "dynamicalArrows": {
      "dataset": "noaa-gfs-forecast",
      "variable": "wind_u_10m",
      "slice": { "init_time": 1766577600000, "lead_time": 21600 }
    }
  }
}
```

`dataset` is an id from dynamical.org's catalog and `variable` the wind's first
component. `slice` has the step along each dimension besides the two of the map,
as the archive's own value: milliseconds since 1970 for a time, seconds for a lead
time. As the map moves, GeoLibre replaces the layer's `geojson` with the arrows of
the new view and records which ones it has under `drawn`; leave that key out when
writing a project by hand. `"moving": true` beside `dataset` asks for moving lines
in place of the arrows, on maps that can draw them. Without `dynamicalArrows` it is
a plain point layer.

A layer may carry persistent attribute joins (Layer properties → Joins): live
left joins that materialize columns from another layer's attribute table —
typically a geometry-less table added via Delimited Text with no coordinate
fields — into this layer's feature properties, matched on a key field:

```json
{
  "joins": [
    {
      "id": "uuid",
      "joinLayerId": "other-layer-uuid",
      "targetField": "name",
      "joinField": "state_name",
      "fields": ["pop_2025", "median_income"],
      "prefix": "census_",
      "enabled": true,
      "addedFields": ["census_pop_2025", "census_median_income"],
      "stats": {
        "matchedCount": 50,
        "unmatchedTargetCount": 2,
        "unmatchedJoinCount": 2
      }
    }
  ]
}
```

`fields` (subset to bring over; omitted = every field except the key), `prefix`,
and `enabled` are optional. `addedFields` and `stats` are engine bookkeeping,
rewritten on every apply: `addedFields` lists the output columns the join added
(so re-applying can strip them first, keeping the operation idempotent), and
`stats` records the last match counts shown in the Joins UI. Joins re-resolve
against the loaded layer set on project open, so a saved copy of the joined
output self-heals if the join table changed.

A vector layer may carry **quick filters** (Layer properties → Quick filters):
data-driven filter controls that narrow what the layer draws without anyone
writing a MapLibre expression. What persists is the _control state_, never the
compiled output, so a saved filter can always be reopened and changed:

```json
{
  "quickFilters": [
    {
      "id": "uuid",
      "field": "state",
      "kind": "categorical",
      "values": ["OR", "WA"]
    },
    { "id": "uuid", "field": "pop", "kind": "range", "min": 200000, "max": null },
    {
      "id": "uuid",
      "field": "founded",
      "kind": "date",
      "dateKind": "iso",
      "start": "1840-01-01",
      "end": "1900-12-31"
    },
    { "id": "uuid", "field": "name", "kind": "text", "operator": "contains", "text": "port" }
  ]
}
```

`kind` picks the control and the comparison: `categorical` (checkboxes over
`values`, plus `includeBlank: true` to keep features whose value is missing,
`null`, or empty, the ones the Dashboard charts group as "(blank)"),
`range` (inclusive numeric `min`/`max`, either side `null` for an open bound),
`date` (inclusive `YYYY-MM-DD` `start`/`end`), and `text` (case-insensitive
`contains` / `startsWith` / `equals` against `text`).
`dateKind` says how the field stores its timestamps — `iso` (the default,
comparing the leading `YYYY-MM-DD` of ISO text), `epochMs`, or `epochS` — and
`enabled: false` mutes a control without discarding what it was answered with.
A control with nothing chosen places no constraint, so an emptied selection
shows every feature rather than none.

A vector layer may also carry a persistent boolean MapLibre expression filter.
This is authored from **Select by Expression → Filter layer** and hides
non-matching features without changing or copying the source data:

```json
{
  "filterExpression": [">=", ["get", "population"], 100000]
}
```

The expression is saved with the project and remains active until it is cleared
from the Select by Expression panel or from the layer's **Clear filters** action.
It combines with Quick Filters and the transient filters described below.

A layer linked to the on-map floor picker carries a `levelFilter`: the field
holding each feature's floor, the picker's `mode` (`all`, `only`, or `below`
for a floor and the ones under it), the chosen `level` as the picker labels it,
and the raw `values` of that field that match the choice:

```json
{
  "levelFilter": {
    "field": "level",
    "mode": "only",
    "level": "0",
    "values": ["0", "0;1", "-1-0"]
  }
}
```

The `values` are resolved from the layer's features when a floor is chosen
(they include OpenStreetMap's multi-floor values such as `0;1`), and the layer is
filtered with `["in", ["get", field], ["literal", values]]`, combined with the
layer's other filters under one `all`. A link without `values` draws every floor
until the app resolves them from the layer's features. Every linked layer shares
one choice.

What is stored is a plain MapLibre expression, so the Expression Builder's `@`
variables (`@project_name`, `@layer_name`, `@feature_count`, `@map_zoom`,
`@map_scale`) are resolved to literal values at the moment the filter is
applied and do not track the map afterwards. Use the MapLibre `["zoom"]`
operator instead when the filter should follow the current zoom.

A point layer using the cluster renderer is worth noting, because MapLibre
clusters at the source, before the renderer evaluates any filter. GeoLibre
therefore narrows a clustered layer's source data by the persistent expression
filter and Quick Filters, so its bubbles and counts follow both. A Time Slider
window, a rule filter, and an embed `setFilter` remain per-feature render
filters and cannot change an already-built cluster, so counts stay unnarrowed by
those while clustering is on.

The compiled filter is combined with the transient `timeFilter` and
`embedFilter` and with the rule-based renderer's hide-unmatched filter under a
single `all`, so a host page's `setFilter`, a Time Slider window, and a user's
quick filter narrow the layer together instead of replacing one another. Quick
filters are also shown in the read-only `layout=viewer` chrome: filtering is a
way of reading a shared map, not of editing it.

When a `geojson` layer enables `style.simpleStyleEnabled`, individual features
may override the layer style with [simplestyle-spec](https://github.com/mapbox/simplestyle-spec)
properties (`stroke`, `fill`, `stroke-width`, `fill-opacity`, ...). GeoLibre also
honors a per-feature `text-color` on text-marker points (used by the Annotations
layer), falling back to `style.textColor` when a feature does not set it.

A vector layer may carry a `popup` block (Style panel → Popup): the design for
what a viewer sees when they click or hover a feature. It decides which fields
appear, in what order, under what labels and value formatting, what titles the
popup, and whether a hover tooltip follows the pointer:

```json
{
  "popup": {
    "click": true,
    "hover": true,
    "titleField": "name",
    "showFeatureId": false,
    "maxWidth": 640,
    "imageHeight": 420,
    "fields": [
      {
        "field": "pop_max",
        "label": "Population",
        "kind": "number",
        "format": { "thousands": true, "suffix": " people" },
        "hover": true,
        "rank": "highest"
      },
      { "field": "region", "label": "Region" },
      { "field": "homepage", "kind": "link", "format": { "linkLabel": "City website" } }
    ]
  }
}
```

Every key is optional, and **a layer with no `popup` block keeps the historical
behavior**: the layer name as the heading, then every property as a row. `click`
defaults to `true` (`false` suppresses the Identify popup); `hover` defaults to
`false`. `fields` narrows and orders what is shown — an absent or empty list
means every visible field, in the data's own order — and a listed field the
feature does not carry is skipped rather than printed empty. Each field's `kind`
is one of `auto` (the untyped rendering: sanitized KML `description` markup and
inline `data:image/*;base64` values as thumbnails), `text`, `number`, `date`,
`link`, or `image`, and `format` carries `decimals`, `thousands`, `dateFormat`
(`date` | `datetime` | `time` | `iso` | `year`), `prefix`, `suffix`, and
`linkLabel`. `hover: true` on a field puts it in the tooltip's short subset; a
tooltip with no flagged field shows the title alone, or nothing when the title
is just the layer name.

`rank` on a `number` field adds where the feature's value stands among the
layer's features under the value in the click popup, such as "12th highest of
67": `"highest"` makes the largest value 1st and `"lowest"` the smallest.
Features that share a value share a place, and a feature with no number in the
field is left out of the ranking and its count. The rank is worked out from the
layer's own features when the popup opens, so it reads a layer whose features
GeoLibre holds. It is ignored on a layer drawn from vector tiles or a DuckDB
query layer rendered by deck.gl (a SQL Workspace result is GeoJSON and ranks),
on one that loads only the features in view (`metadata.viewportLoading`, an
ArcGIS feature layer on the MapLibre map or a layer of wind arrows), on a field
of any other `kind`, and in the hover tooltip. It counts every feature the layer
holds, including ones a filter currently hides; for a layer whose download
stopped at its feature limit, those are the features that loaded.

`maxWidth` (288-1200) is how wide the click popup may draw and `imageHeight`
(40-1200) how tall an `image` field's thumbnail may draw inside it, both in CSS
pixels; each is clamped to its range and `maxWidth` is capped by the viewport
besides, so neither can produce a popup that blankets the map. Absent, the
popup keeps its default width and image height. A thumbnail keeps its aspect
ratio, so `imageHeight` alone does little for a landscape photo without
`maxWidth` to match.

`titleField` leads the popup with a feature's own value instead of the layer
name; `titleExpression` (a MapLibre expression source) wins over it, and both
fall back to the layer name when they produce nothing. `bodyExpression`
replaces the whole body — the field rows and the `id` row with them — with a
sentence built from the feature's properties, so `showFeatureId` has no effect
while one is set.

`fieldVisibility` stays authoritative: a field marked `"hidden"` or
`"excluded"` never reaches a popup, even when the `popup` block names it — the
popup design selects from what is visible, it cannot re-expose what the author
hid. That holds for the expressions too: `titleExpression` and `bodyExpression`
are evaluated against the visible properties only, so a `["get", …]` cannot
pull back a hidden column or one of GeoLibre's internal ones. Raster pixel identify goes through a different path and ignores `popup`.

### Descriptive metadata

A layer may carry a `descriptiveMetadata` block: the catalog description edited
in the layer's **Metadata** dialog (layer menu → Metadata). It documents the
data and changes nothing about how the layer renders. It is separate from the
layer's `metadata` record, which holds internal state the renderers and plugins
key off.

```json
{
  "descriptiveMetadata": {
    "title": "Rivers of Tennessee",
    "abstract": "Major rivers digitized from 1:24k topographic maps.",
    "keywords": ["hydrology", "rivers"],
    "license": "CC-BY-4.0",
    "attribution": "© Tennessee GIS",
    "contact": { "name": "Ada Lovelace", "email": "ada@example.org", "organization": "TN GIS" },
    "lineage": "Digitized in 2019; generalized with Douglas-Peucker (10 m).",
    "temporalExtent": { "start": "2019-01-01", "end": "2019-12-31" },
    "links": [{ "href": "https://example.org/rivers", "rel": "about", "title": "Project page" }]
  }
}
```

Every member is optional and every value is a string (or a list of them).
`license` is an [SPDX identifier](https://spdx.org/licenses/) or free text.
`temporalExtent` bounds are ISO 8601 dates (`YYYY-MM-DD`) or date-times;
either may be left out for an open interval. A link needs an absolute `href`;
`rel` is a link relation (`related` when omitted) and `title` a label. On load,
blank members, blank or duplicate (case-insensitive) keywords, and links with no
`href` are dropped, and a block left with nothing in it is removed — an empty
`descriptiveMetadata` is never written. Malformed values (an email without a
domain, an impossible date) are kept so the dialog can show and fix them; the
dialog refuses to save them.

The dialog's **Export as STAC Item** writes the block as a
[STAC 1.0](https://github.com/radiantearth/stac-spec/tree/v1.0.0) Item: the
layer id as `id`, the layer's WGS84 extent as `geometry`/`bbox`, `title` (the
layer name when unset), `abstract` as `description`, `keywords`, `license`, the
contact as a `producer` provider, `lineage` as `processing:lineage` (with the
processing extension declared), the temporal extent as `datetime` or
`start_datetime`/`end_datetime`, the links, and a `data` asset for a remote
source URL (a `tiles` asset when it is a `{z}/{x}/{y}` tile template). A
license that is not an SPDX-style identifier is exported as `proprietary` with
the text in `geolibre:license`; the attribution goes to `geolibre:attribution`. A layer with no temporal extent is stamped with the
export time, since STAC requires a `datetime`. Exporting a vector layer to
GeoParquet writes the block as JSON into the file's Parquet key-value metadata
under `geolibre:metadata`, beside the `geo` key.

### Planetary Computer layers

A layer drawn by the Planetary Computer panel is a `raster` layer with no tile
URL. Its `metadata` describes what to draw, and the panel rebuilds the layer
from it when the project opens (MapLibre renderer only):

| Key                                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sourceKind`                              | `"planetary-computer-raster"`. With `externalNativeLayer: true`, marks the layer as the panel's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `planetaryComputerLayerType`              | `"item"` for one STAC item, `"mosaic"` for many composited. (`"collection"`, written by older versions, is read as a mosaic with no search filter.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `stacCollectionId`                        | The STAC collection id, e.g. `sentinel-2-l2a`. Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `stacItemId`                              | The STAC item id. Required for an `item` layer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `stacSearchParams`                        | Mosaic only. The STAC search selecting its items: `datetime` (RFC 3339 range), `query` (e.g. `{"eo:cloud_cover": {"lte": 10}}`), `sortby`, `filter`. The search is registered again on every open, because a registered search id expires and is never saved.                                                                                                                                                                                                                                                                                                                                                                  |
| `presetName`                              | A render preset of the collection (`true-color`, `ndvi`, ...).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `renderParams`                            | Data API render parameters: `assets`, `expression`, `asset_as_band`, `rescale` (`"min,max"`), `colormap_name`, and so on. Parameters that select bands (`assets` or `expression` here, or a nonempty top-level `assets`) are a complete render and are used as saved: a `presetName` beside them is only a label, and its own expression or colormap is not applied. Without a band selection, the parameters are applied over the named preset's, or over the collection's default preset when none is named, so a lone `rescale` overrides just the stretch. With no parameters at all, the named or default preset is used. |
| `assets`                                  | The asset names rendered (empty for an expression).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `bounds`                                  | `[west, south, east, north]`, used by zoom-to-layer and to bound a mosaic's tile requests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `stacDatetime`                            | Item layers written by the app: the item's acquisition datetime. Informational.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `identifiable`                            | `true`: Identify reads the layer's pixel values through the Data API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tileType`                                | `"raster"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sourceId`, `sourceIds`, `nativeLayerIds` | The MapLibre source and layer ids the panel creates: `nativeLayerIds` is `[<layer id>]` and `sourceId` is `<layer id>-source`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The Python API (`Map.add_planetary_computer`) and the MCP server
(`add_planetary_computer_layer`) write this shape without contacting the
service.

## Layer types

| Type             | Status                                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `geojson`        | Supported for imported files and GeoJSON URLs                                                                                                                                                      |
| `xyz`            | Supported for raster tile templates                                                                                                                                                                |
| `wms`            | Supported as tiled WMS GetMap layers                                                                                                                                                               |
| `wmts`           | Supported for WMTS raster tile templates                                                                                                                                                           |
| `raster`         | Supported for raster tile templates; with `source.ionAssetId` and `metadata.sourceKind: "cesium-ion"`, a Cesium Ion imagery asset the 3D globe loads with the app's Ion token (3D only)            |
| `vector-tiles`   | Supported for MapLibre vector tile sources                                                                                                                                                         |
| `mbtiles`        | Desktop: local MapLibre protocol over Tauri. Browser: in-memory sql.js, not restored on reopen                                                                                                     |
| `arcgis`         | Supported for ArcGIS VectorTileServer layers (FeatureServer layers are saved as `geojson`, and MapServer/ImageServer layers as `raster`)                                                           |
| `pmtiles`        | Supported through the Components plugin                                                                                                                                                            |
| `cog`            | Supported for COG and GeoTIFF raster layers                                                                                                                                                        |
| `flatgeobuf`     | Supported through the Components plugin and imported as GeoJSON when loaded as a local vector file                                                                                                 |
| `zarr`           | Supported through the Components plugin                                                                                                                                                            |
| `lidar`          | Supported through the Components plugin                                                                                                                                                            |
| `gaussian-splat` | Supported through the Components plugin                                                                                                                                                            |
| `geoparquet`     | Imported as GeoJSON via DuckDB-WASM                                                                                                                                                                |
| `duckdb-query`   | Supported for SQL query-result layers                                                                                                                                                              |
| `deckgl-viz`     | Supported through the Deck.gl Layer plugin                                                                                                                                                         |
| `video`          | Supported for georeferenced video overlays                                                                                                                                                         |
| `image`          | Supported for georeferenced image overlays (KML ground overlays, the Georeferencer, NetCDF grids)                                                                                                  |
| `3d-tiles`       | Supported through the `maplibre-gl-3d-tiles` package; with `source.ionAssetId` and `metadata.sourceKind: "cesium-ion"`, a Cesium Ion tileset the 3D globe loads with the app's Ion token (3D only) |
| `streaming`      | Live WebSocket, Server-Sent Events (SSE), MQTT, or OGC SensorThings API point and trail layers (`streaming` config block)                                                                          |

## API

```typescript
import {
  createEmptyProject,
  parseProject,
  redactCredentials,
  serializeProject,
} from "@geolibre/core";
```

## Credential redaction

A local project may contain credentials needed to restore authenticated data,
including layer request headers, geocoding API keys, environment variables, and
plugin settings. Any project leaving the local workspace must pass through
`redactCredentials(project)` first. GeoLibre applies this invariant to Share,
standalone HTML export, embed snapshots, and collaboration snapshots. On the
desktop app, geocoding API keys and uniquely named secret environment
variables move to the OS keychain rather than the file; see
[Credential storage](architecture.md#credential-storage). Duplicate or
nameless secret environment rows cannot be stored under a unique account, so
Local Save and Save As offer the same keep/strip prompt used when the keychain
is unavailable or the web build contains project credentials.

A layer `source.requestHeaders` value may reference an environment variable as
`${NAME}`, e.g. `"Authorization": "Bearer ${TILES_TOKEN}"`. The reference is
saved as written and resolved from the enabled `environmentVariables` rows when
the request is made; a header whose variable is unset or empty is not sent. A
value that is only an optional scheme word followed by one reference survives
redaction; any other header value is removed.

Each `preferences.environmentVariables` row may carry `"secret": false`. Rows
without it are secrets: redaction removes them, and the desktop app stores
their values in the keychain when they have a unique, nonempty name. Rows
marked `"secret": false` are ordinary values: they stay in the file and survive
Share and export.

Saved model and processing-history parameter bags do not currently accept
credentials and are treated as structural project content. If a future
processing tool accepts credentials, those fields must be added to the central
redaction registry and traversal.

The redaction pass removes credential-bearing fields and authentication
parameters in URLs while preserving non-secret broker references. External
plugin settings are arbitrary, so they are omitted from egress snapshots by
default. Recipients retain the plugin manifest and activation metadata, but
must configure their own settings.
