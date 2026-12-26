# Cesium renderer

Choose **View → Rendering engine → Cesium** to render the primary workspace as
a native CesiumJS globe. Cesium is also available from the rendering-engine
menu in every split pane, so a project can place a globe beside any of the
other three engines. Primary and pane choices are saved with the project.

## Credentials

The globe works without a Cesium ion token: it drapes the project basemap as
its base imagery, uses keyless Terrarium elevation (or a configured COG) for
terrain, and shows a hint that links to the token setting. A token adds
Cesium World Terrain, Ion World Imagery as the fallback for a basemap with no
raster form, and access to ion-hosted assets. The hosted web version bundles a
demo token; the desktop and mobile apps need your own for those features.

Enter the token under **Settings → Environment Variables → Cesium Ion token**.
It is stored on the current device rather than in the project file. Developers
can alternatively set `CESIUM_TOKEN` or `VITE_CESIUM_TOKEN` at build time. See
[Optional 3D globe credentials](getting-started.md#optional-3d-globe-credentials-cesium-ion).

## Supported paths

- Styled GeoJSON, including categorized, graduated, rule-based, expression,
  proportional, marker, cluster, label, pattern, extrusion, and Z-aware
  rendering. Labels follow their anchor, offset, maximum width, and
  data-defined size, colour, opacity, and visibility; they are not rotated,
  not drawn along a line's path, and not thinned by collision. Points and
  labels on the far side of the Earth are hidden. Extrusion height, base
  and colour expressions that read `["zoom"]` are evaluated at the camera's
  fractional zoom and refresh when the camera stops moving, not on every
  frame. A polygon whose coordinates carry Z keeps its vertex heights as the
  floor, raised by the extrusion base, so stacked floors with Z values no
  longer all start at their vertex heights.
- XYZ, WMS, WMTS, COG, raster PMTiles, local MBTiles, image overlays, and other
  tile sources connected through GeoLibre's protocol bridge. COGs whose JPEG
  tiles omit their own tables (Maxar/Vantor open data) decode through
  geotiff.js, as on the 2D map.
- Vector tiles, vector PMTiles, and vector MBTiles draped through a hidden
  MapLibre renderer so their Style Specification output is preserved.
- Native 3D Tiles, Cesium ion tilesets and imagery, CZML, KML/KMZ, I3S scene
  layers, supported point clouds, and Gaussian-splat tilesets.
- Globe-native picking and highlighting, extent drawing, draggable placement,
  screenshots, print layouts, video and camera tours, terrain-aware elevation
  profiles, and environment effects.

The Layers panel retains unsupported content rather than deleting it. Such a
layer is marked as unavailable for the active engine and returns when the
project is switched to a compatible renderer. Plugins follow the same model:
only plugins whose `engines` list contains `cesium` remain active.

## Plugin controls

A plugin control on the globe receives the same MapLibre-shaped map it gets
on the ArcGIS renderer (issue #3088): camera, pointer events and DOM act on
the globe, and its Style Spec calls (`addSource`, `addLayer`,
`setPaintProperty`, `getStyle`, ...) are recorded into a style that is never
drawn as such. What that style holds reaches the globe in two ways:

- A layer the plugin mirrors into the GeoLibre store (a Web Services WMS or
  tile layer, STAC footprints) is drawn by the globe's layer sync from that
  store record, like any other layer.
- Any other GeoJSON layer (a grid, a graticule, a selection outline, a draw
  preview) is drawn as ground-clamped globe entities. Fill, line, circle and
  text layers are drawn with filters, zoom ranges, data-driven and zoom
  expressions, and text anchors and offsets evaluated per feature as MapLibre
  evaluates them. Lines and polygon edges follow rhumb lines, as a straight
  segment on the 2D map does. Points and labels past the horizon are hidden.
  Icons, fill patterns, extrusions and text along lines are not drawn, and
  labels have no collision handling.

Layer-scoped events (`map.on("click", layerId, ...)`, `mouseenter`,
`mouseleave`) and a point `queryRenderedFeatures` answer from whichever of
the two draws the layer, including the `layer-<id>-fill`-style ids MapLibre
derives for a store layer. `dragPan.disable()` and `scrollZoom.disable()`
suspend the globe's own camera inputs, so a control's box or line drawing
receives the drag; the `mousedown`/`mousemove`/`mouseup` events a browser
drops during a press on the globe are re-dispatched for it. Plugins read this
map through `getControlMap` in `packages/plugins/src/plugins/style-map.ts`.

A custom layer has no WebGL context to render into on the globe, so
`addLayer` with `type: "custom"` throws and a control that needs one fails to
mount, as before. Raster files added through the host's COG helpers import as
store `cog` records the globe draws natively, FlatGeobuf routes through the
store-bridged Vector panel so imported features render as GeoJSON on the globe,
and **Deck.gl layer** and **3D model (glTF)** stay available in Add Data
(drawn natively via `cesium-deck-viz`). The LiDAR, Gaussian splat, and DuckDB
panels rely on deck.gl or custom WebGL layers that cannot mount on the globe's
control host, so they are disabled in Add Data and the command palette on the
globe.

The Web Services catalogs (FEMA NFHL, USGS National Map, US EPA EnviroAtlas,
NASA Earthdata, NASA Earthaccess, Earthdata GIS, Ocean Data Platform, GeoLens,
Hugging Face, OpenAerialMap, Vantor Open Data, Fields of the World, USGS 3DEP, Satellite
Embeddings, and the STAC browsers), Esri Wayback, Gridlines, and the DGGS
grids run on the globe this way. Street View runs too: its location marker is a DOM element the
globe positions over the canvas each frame (`cesium-dom-marker.ts` in the
plugins package), in place of MapLibre's `Marker`, which reads a map
transform the facade does not have.
The Sentinel-2 explorer runs on the globe too, with two differences. The
globe draws its MGRS grid as one ground entity per cell, and the whole grid
(about 35,000 cells) would stall it, so the explorer hands the globe only the
cells in view and draws none, with a "zoom in" hint, while the view holds
more than 1,000. Scenes added as true color or single bands are COG store
layers and draw as on MapLibre; the band composites and indices are tiles of
a MapLibre protocol and stay MapLibre-only.
USGS NLDI and Reverse Geocode run as well: their popups go through
`createMapPopup` (`map-popup.ts`), which keeps MapLibre's `Popup` on a MapLibre
map and otherwise places the same markup through `project()` on every frame
(the facade fires `render` from the scene's `postRender`). The facade also
drops the `click` that ends a drag, as MapLibre's click tolerance does, so
panning the globe does not trigger a click-driven control.

Overture Maps runs on the globe through the vector tile drape. Its control
adds the Overture PMTiles layers to the map itself, which the facade only
records, but each visible source layer is also a Layers-panel row carrying the
control's colour and size as its style, its tile layer as
`source.sourceLayer`, and the `drapeAsVectorTiles` metadata flag. The drape
(`drapeRecord` in `cesium-drape.ts`) drops that row's control-owned markers
and draws it as a plain vector tile layer, so toggling, recolouring and
resizing in the panel, and Layers-panel visibility and opacity, reach the
globe. Style panel colour and size edits on these rows also apply on the globe,
while on the 2D maps the Overture control's own colour and size controls set
the paint. Draped content is flat, so the Style panel's 3D extrusion does not
apply there, and the panel's "Inspect features on click" opens no popup on
the globe (picking draped content is not implemented yet).

Dynamical runs on the globe too: its weather layers go through
`addZarrRasterLayer`, which on the globe adds a store `zarr` record with the
Icechunk repository registered as the layer's store, so zarr-cesium draws it
and the panel's sliders re-slice it through the record. Store Zarr layers
carried over from a 2D map forward their `proj4` definition (or resolve numeric
EPSG codes offline through `resolveEpsgProjection`) to zarr-cesium so projected
grids render on the globe, and regional layers with `source.minZoom` set
`ImageryLayer.minimumTerrainLevel` (plus a tile-level request guard) so zoomed-out
views do not read chunks across the whole globe. Point time series read the
repository directly, so they work for every dataset; the picked point is a
GeoJSON circle the globe draws as an entity. A renderer swap restarts the
panel, so a picked point does not carry over. Winds as arrows or moving lines
stay on the 2D maps: the globe draws no derived geometry (`geometryGenerators`
in `MapEngineCapabilities`), so the panel refuses to add them there, and an arrow
layer that a project already has shows nothing and reads nothing.

USGS LiDAR searches and draws its footprints through the facade too. Its
deck.gl overlay has nothing to draw into, so each cloud it loads is listed as
a store `lidar` row. A row with a COPC, LAS or EPT URL is decoded and streamed
by the globe as a point cloud of its own, and the control's own streaming is
paused for it, resuming if the row goes while the cloud stays loaded. A row
the globe cannot draw (no such URL) keeps the control's stream, though on the
globe that stream's overlay has no map to draw on. A cloud the globe accepts
but then fails to load does not fall back to the control's stream. The panel's
opacity slider is forwarded to the drawn rows. The plugin leaves the
projection alone on the globe, where Mercator would morph the scene into 2D.

Timelapse has no native frame stack to add on the globe. Its one store layer
carries the active year's tile template instead, so a year step is a store
update the layer sync redraws as a new imagery layer (ArcGIS draws it the same
way). Playback, the provider picker and the year badge work; recording needs
the 2D map canvas, so Record is disabled there.

The remaining built-in plugins also run on the globe:

- **Layer Control**: mounts `LayerControlHost` on the primary globe (driven by
  the GeoLibre store and the globe's Background visibility/opacity, with the
  MapLibre style-editor buttons hidden).
- **Basemaps**: filters its catalog to raster basemaps and vector styles with a
  Cesium imagery mapping (OpenFreeMap and Protomaps), resolves keyed tile URLs
  from the control facade, and stacks raster basemap layers beneath user data
  layers.
- **Components**: mounts its Cesium-compatible control subset (`spinGlobe`,
  `fullscreen`, `north`, `search`, `viewState`, `measure`, `bookmark`, `print`,
  `colorbarGui`, `legendGui`, `htmlGui`) over the control facade.
- **Annotations** and **Dimensions**: run through `getControlMap`, render
  committed `text_marker` labels natively in `CesiumLayerSync`, and hide
  projected markers, popups, and snap targets past the 3D horizon.
- **GeoEditor**: adapts Geoman to the Cesium control facade (`geo-editor-cesium.ts`)
  with interactive horizon-aware DOM handles, `createMapPopup`-backed popups,
  screen-box feature queries, a circle fallback for marker points, and transient
  suppression of the store Sketches layer during active editing.
- **Mapillary**: drapes sequence lines and image/overview vector tiles through
  `DRAPE_AS_VECTOR_TILES`, decodes MVT tiles directly for click/double-click
  image selection, and renders the active image marker and sequence highlight
  as control-overlay GeoJSON entities.
- **Directions**: runs `@maplibre/maplibre-gl-directions` on the control facade
  with top-to-bottom feature picking, per-graphic hit tolerances, preserved
  mouse button state for dragging waypoints, and `"idle"` notifications after
  overlay redraws.
- **Time Slider**: drives bound vector layers, Zarr selector cubes, and KML
  time overlays directly through the store, mirrors XYZ/WMS/TiTiler-COG and
  GeoJSON dock sources into store layers (rewriting single-COG GPU/WASM sources
  to TiTiler), and supports single-pixel Identify on the globe.
- **Layer Swipe**: uses Cesium's native `ImageryLayer.splitDirection`,
  `Cesium3DTileset.splitDirection`, and `scene.splitPosition` with an
  interactive vertical divider bar and right-docked layer picker (vertical
  left/right split for imagery and 3D Tiles; GeoJSON overlays remain full-globe).
- **Route Animation**: renders animated 2D ground-clamped and 3D Z-elevated
  trails and heading-rotated markers via a dedicated Cesium `CustomDataSource`
  with `CallbackProperty` updates, 60 fps camera follow via `setCameraView`
  (with `keepOnTerrain`, so a paused camera is corrected as terrain loads),
  and canvas video recording.
- **Deck.gl Layer**: `CesiumLayerSync` draws all 14 deck.gl layer kinds
  natively on the globe (including Marching Squares `contour` isolines,
  Gaussian KDE `heatmap` imagery overlays, and extent-scaled `screen-grid`
  bins), while `overlay.ts` skips initializing a 2D deck.gl overlay on Cesium.
- **GeoAgent**: supplies Cesium-aware `Marker` and `Popup` shims, populates
  URL-fetched GeoJSON, image, clustered, draped vector-tile, and
  control-overlay native layers in the store, and syncs agent visibility and
  opacity commands back to store layers.
- **SamGeo**: runs through `getControlMap` with prompt points and boxes drawn
  through the control facade and mask results added as store GeoJSON layers.
- **Point Cloud Annotation**: exposes decoded and streamed COPC, EPT, and
  LAS/LAZ point clouds (with ASPRS classifications, node ranges, pause/resume,
  and live recoloring) through `CesiumSceneHandle.pointClouds`, rendering
  selection highlights, 3D cuboid wireframes, and 3D vector overlays as native
  Cesium primitives.

## Scene and camera

The globe provides 3D, 2D, and Columbus scene modes, terrain, native globe
lighting, and a camera translated to and from GeoLibre's shared longitude,
latitude, zoom, bearing, and pitch state. Mixed panes synchronize by ground
resolution rather than raw zoom, keeping their apparent scales aligned even
when panes have different sizes.

## Loading and architecture

Cesium's JavaScript is loaded only when the first Cesium canvas mounts. Its
Workers, Assets, and Widgets are staged with the application and resolved from
`CESIUM_BASE_URL`; choosing another engine unmounts the Cesium canvas and
releases its rendering resources.

`CesiumEngine` implements the shared `MapEngine` interface, and
`CesiumLayerSync` translates project layers into Cesium data sources, imagery
layers, and primitives. See [3D globe view (CesiumJS)](architecture.md#3d-globe-view-cesiumjs)
for the detailed implementation, compatibility boundaries, camera conversion,
and persistence model.

CesiumJS is open source under the Apache 2.0 license. Cesium ion is a separate
hosted service with its own account terms and usage limits.
