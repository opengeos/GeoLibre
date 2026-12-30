# Maintenance Notes

This page collects the repository rules that are easy to break **silently** —
hand-written mirrors of unexported upstream constants, coverage and audit gates,
publishing layouts, and generated files. `CLAUDE.md` links here rather than
restating any of it.

If you are just getting set up, read [Contributing](contributing.md) first.

## Dependency bumps that need a manual check

Several features depend on values or DOM contracts that upstream packages do not
export, so GeoLibre mirrors them by hand. Drift usually produces **no build
error** — the feature just stops working. After bumping any of the packages
below (**including Dependabot PRs**), do the listed check and run the frontend
suite.

`tests/upstream-contracts.test.ts` checks the **installed** package for the
exact shape each mirror below relies on — a class name in the published files,
a private field on a real instance, a constant, a snippet of a method body — and
its failure message names the section here to read. Mirrors with a dedicated
real-package test of their own (named in their section) are not repeated there.
Packages that touch the DOM or WebGL at import are checked against their
published files' text rather than imported. A test there passing is not the
whole check: semantics the shape cannot show (ordering, pixels, network
behaviour) still need the manual steps listed. When you add a mirror, add its
contract there too.

### Patched packages (`patches/`)

`postinstall` applies the `patch-package` patches in `patches/`, and each patch
file names the exact version it was made against. A bump that moves a patched
package past that version fails `npm install` in CI. Regenerate the patch
against the new version (or drop it if upstream fixed the bug), rename the patch
file, and update `package-lock.json` in the same PR.

`@carbonplan/zarr-layer` is declared with an exact version (no `^`) in both
`apps/geolibre-desktop` and `packages/plugins`. It carried a patch until 0.10.0,
which shipped the same non-throwing uniform lookups upstream (the layer vanished
at zoom >= 12 on Mesa GPUs without them). Before bumping it, confirm
`createShaderProgram` in its `dist/index.js` still looks up `shift_x`,
`shift_y` and `u_worldXOffset` with `gl.getUniformLocation`, not
`mustGetUniformLocation` (`tests/upstream-contracts.test.ts` checks this).

### `geolibre-wasm` (`packages/processing/package.json`)

- **Processing menu catalog.** `ProcessingMenu.tsx` renders from a checked-in,
  auto-generated catalog, `apps/geolibre-desktop/src/lib/whitebox-menu-catalog.ts`
  (do not hand-edit). Run `node scripts/gen-whitebox-menu-catalog.mjs` and commit
  the result, or new/renamed WASM tools silently miss the menu. The Processing
  _dialog_ lists tools dynamically, so the gap only shows in the menu. Whitebox
  translations are optional external packs in `opengeos/geolibre-language-packs`,
  not entries generated into GeoLibre's bundled locale JSON.
- **`MAX_VECTOR_PMTILES_ZOOM`** (`packages/processing/src/wasm-convert.ts`)
  mirrors the deepest zoom `vector_to_pmtiles` accepts (18 — past it the tool
  exits with `validation error: max_zoom must be <= 18`). The cap lives inside
  the WASM binary and is not exported. If it drifts, the browser's Vector to
  PMTiles either refuses a zoom the tiler would now accept, or accepts one it
  will reject after the user has waited. This is **not** the sidecar's cap:
  freestiler allows 24 (`MAX_PMTILES_ZOOM` in `ConversionDialog.tsx`, mirroring
  `backend/geolibre_server/geolibre_server/app/conversion.py`), and the dialog
  validates against whichever engine is about to run.
  `tests/wasm-convert.test.ts` fails if the mirror drifts.
- **`RoutingGraph` mirrors the JS network search.** The local network tools
  (`packages/processing/src/local-network.ts`) run their Dijkstra, A* and
  turn-rule searches in geolibre-wasm's `RoutingGraph` when it loads
  (`local-network-wasm.ts`) and fall back to `LocalNetwork.searchJs`
  otherwise. The Rust search copies the JS one step for step (heap, tie
  order, budget charging, the weighted stop), so the two must change
  together: a search change in either repo needs the same change in the
  other. `tests/local-network-wasm.test.ts` runs randomized networks and the
  whole routing suite through both engines and fails on any difference; it
  skips itself only when the installed geolibre-wasm has no `RoutingGraph`.
- **`DISTANCE_SEGMENTS` / `NON_DISTANCE_NAMES`**
  (`apps/geolibre-desktop/src/lib/whitebox-distance-params.ts`) decide, by
  parameter _name_, which Whitebox parameters are ground distances and so get the
  Processing dialog's metric unit picker (GeoLibre#1540). The segments are
  generic (`tolerance`, `radius`, `length`, `resolution`), so a tool can carry a
  matching name that is not a length — `corridor_tolerance` is a 0–1 fraction.
  Those are safe today only because the picker is confined to tools whose every
  dataset input is a vector layer, and the colliding names happen to sit on
  imagery/LiDAR tools; that is a coincidence, not a guarantee. Scan the new
  catalog for a `double` matching the rule whose description reads as a fraction,
  ratio, angle or weight, and add it to `NON_DISTANCE_NAMES`. If one is missed,
  that tool's field offers metres and silently converts a dimensionless number as
  if it were a distance.

### `geotiff` (`packages/processing/package.json`) — private `actualizedFields`

`readRasterData` (`packages/processing/src/raster-client.ts`) pads a
`SampleFormat` tag shorter than `SamplesPerPixel` so geotiff.js can decode
band 2+ of such files (older geolibre-wasm COGs carry one). geotiff.js reads
the tag from several places, so the pad replaces the parsed value in the
image's private `fileDirectory.actualizedFields` map (keyed by tag number, 339).
If a bump renames or reshapes that map, the pad stops working and those files
fail again with "Unsupported data format/bitsPerSample";
`readRasterData` warns when the map is missing, and
`tests/upstream-contracts.test.ts` checks the map and key on a real image.

### `pmtiles` (`packages/map/package.json`) — cache and header internals

`remotePMTilesArchive` (`packages/map/src/pmtiles-layer.ts`) reads a remote
archive through `RemoteSource`, which calls `FetchSource.setHeaders` before each
read so plugin request headers reach it, and through `RetryingCache`, a
`SharedPromiseCache` subclass that empties the cache's `cache` and
`invalidations` maps when a read fails, because the library keeps a failed read
for good. If a bump stops sending `customHeaders` or keeps reads somewhere else,
plugin headers or the retry stop working with no build error. The "plugin app
API PMTiles archives" suite in `tests/app-api.test.ts` drives the real package for
both. It cannot show that `getBytes` still copies `customHeaders` before its
first `await`, which keeps each read in flight on its own headers; read the
method after a bump.

### `maplibre-gl`

MapLibre is pinned to an exact version (6.23.1, style spec 27.7.0, both also
in the root `overrides`). Dependabot does not move the overrides, so a bump PR
that leaves them behind nests a second `maplibre-gl` and fails the build with
`... is not assignable to parameter of type 'IControl'`; move all of them
together.

- **The camera has no transform from 6.19.** MapLibre 6.19 removed its
  `Transform` classes: `map._camera` keeps its state in a store and derives a
  read-only `projectedCamera`, and the per-projection camera math
  (`getCameraAltitude`, `isLocationOccluded`, ...) is no longer reachable from
  the map. Three places stand in for it, each with a test against the installed
  engine:
  - `map-transform-compat.ts` gives `@deck.gl/mapbox` a `map.transform` that
    reads `height`, `elevation` and `_nearZ`/`_farZ` from the live
    `projectedCamera`, and re-exposes `map.painter.transform` delegating to
    `map.transform` for `@dvt3d/maplibre-three-plugin` (used by
    `maplibre-gl-splat`, which reads `painter.transform.fov` and camera fields
    in `MapScene` / `CameraSync`) (`tests/map-transform-compat.test.ts` and
    `tests/upstream-contracts.test.ts`). Without it deck.gl overlays throw once
    terrain is on and Gaussian Splatting fails to open.
  - `cameraAltitudeFromProjectedCamera` (same file) mirrors MapLibre's
    `getCameraAltitude` for the Eye alt readout; its test compares it with the
    installed engine's own camera math on Mercator and globe cameras.
  - `globe-popup-occlusion.ts` reads the opacity MapLibre's own
    `Popup._updateOpacity` writes, since there is no transform left to ask
    (`tests/globe-popup-occlusion.test.ts`).
- **Blend composites** follow the renderer, not just the spec. Style spec 26.9
  lists `fill-extrusion-layer-opacity`, but GL JS does not implement it yet
  (its `sdk-support` is maplibre-gl-js#4492), so `COMPOSITE_LAYER_TYPES` stays
  fill and line. `tests/layer-blend-modes.test.ts` counts only the
  `*-layer-opacity` properties the reference JSON marks as supported in js, so
  it fails once extrusions can composite and the caveat can be lifted.
- **Print-capture pole visibility** uses public projection/unprojection in
  production. `tests/print-visible-poles.test.ts` also exercises the installed
  package's private camera modules (a globe camera view state from
  `src/store/camera_view_state.ts`, `projectCamera` and `getCameraMath` from
  `src/camera/*`) with a pitched southern camera that sees
  only the North Pole. Keep this test aligned with the installed engine on
  upgrades. A pole projected inside the viewport can still be occluded;
  capture metadata requires an unprojection round trip and records image pixels
  so layout crops can exclude the pole correctly.
- **Moving wind lines** (`packages/plugins/src/plugins/dynamical-line-layers.ts`)
  work out where each line is on screen from the matrices and the clipping plane
  that MapLibre gives a custom layer, the way its shaders do; asking
  `map.project` for every line in every frame takes many times longer.
  `tests/dynamical-line-layers.test.ts` compares the outcome with the installed
  engine's own cameras (private modules in `src/camera/*`), on a flat map and a
  globe that are turned and tilted. If a bump moves those files, the test fails
  at its imports.
- **`{quadkey}` tile templates** (`apps/geolibre-desktop/src/lib/xyz-url.ts`)
  keep the placeholder for each engine to fill in. `tests/xyz-quadkey.test.ts`
  checks MapLibre's part against the installed package's private
  `src/tile/tile_id.ts`, which the published package ships: it builds a tile
  URL with `CanonicalTileID.url`, which MapLibre doesn't export. If a bump moves
  that file, the test fails at its import. Point the import at the new path, and
  check that the raster source still builds its tile URLs with that method.

- **`GLOBE_CONTROL_TOGGLE_SELECTOR`** (`packages/map/src/globe-control-toggle.ts`)
  mirrors the class names MapLibre's own `GlobeControl` puts on its toggle button
  — `maplibregl-ctrl-globe` and `maplibregl-ctrl-globe-enabled`, swapped on every
  projection change. `MapCanvas` persists a projection change from a **click** on
  that button rather than from the `projectiontransition` event, because style
  initialization and project reconciliation emit that event too and a stale one
  overwrites the projection of a project that has just loaded.
  `tests/globe-control-toggle.test.ts` builds a real `GlobeControl` and fails if
  the mirror stops matching.
- **Per-layer blend modes** (`packages/map/src/layer-blend-modes.ts`) wrap three
  _unexported_ `maplibre-gl` internals, because MapLibre renders every layer into
  one canvas and ships no per-layer blend API (upstream draft:
  maplibre/maplibre-gl-js#8073). The wrappers are `Painter.prototype.renderLayer`
  (brackets one layer's draws), `Painter.prototype.useProgram` (tells the
  layer-opacity composite draw, program `layerComposite` since maplibre-gl 6.18
  and `layerOpacity` before, from the draws feeding it), and
  `Context.prototype.setColorMode` (the single place every draw resolves GL blend
  state). Fill and line layers additionally get `fill-layer-opacity` /
  `line-layer-opacity` pinned just under 1 by `style-mapper`, which elects
  MapLibre 6's render-to-texture composite so a layer blends **as a whole** rather
  than once per overlapping polygon. `installLayerBlendModes` feature-detects
  every seam and disables the feature (hiding the Style-panel control) rather than
  breaking the map, so drift fails _quietly_ — which is why
  `tests/layer-blend-modes.test.ts` asserts the seams and
  `e2e/blend-modes.spec.ts` asserts real pixels. Run both on a bump.

  See [Adding a blend mode](#adding-a-blend-mode) before extending the list.

- **`DEFAULT_MARKER_OFFSET_Y`**
  (`apps/geolibre-desktop/src/components/storymap/storymap-engine.ts`) mirrors the
  `-14` px vertical offset `maplibregl.Marker` applies to its default pin.
  `createStoryMapMarker` (also reused by Field Collection's capture marker in
  `apps/geolibre-desktop/src/lib/field-collection-map.ts`) positions that pin by
  hand on every engine (Mapbox, Cesium, ArcGIS, and MapLibre alike), so if a bump changes the default pin's
  anchor or offset, story markers drift off their coordinate with no error.
  `tests/upstream-contracts.test.ts` reads the default offset out of the
  published bundle and fails if it moves; still play a story on a non-MapLibre
  renderer if the pin's anchor changed.
- **Terrain DEM state** (`sampleMapTerrain` in `packages/core/src/elevation.ts`)
  reads the internal `map.terrain` object's `getElevationAndDEMStateForLngLat`
  (to tell an unloaded DEM tile's 0 from a real 0 m) and
  `getDrawnElevationForLngLat` (the Route Animation flight plan samples only
  terrain that is drawn). Both are new in 6.22 and return heights with the
  exaggeration applied. Without them the sampler falls back silently: a loading
  tile reads 0 m again and flight plans take MapLibre's coarse parent-tile
  heights. `tests/upstream-contracts.test.ts` checks that the bundle still
  defines both methods; after a bump also check the signatures in
  `maplibre-gl.d.ts` and plan a flight over terrain.
- **Map CRS** (`packages/map/src/map-crs.ts`, issue #1128) uses
  `addProjection`, `importScriptInWorkers` and the workers'
  `setProjectionHandler`, all `@experimental` upstream, so a minor release may
  change them. The handler script is proj4's UMD build (`proj4/dist/proj4.js`,
  read with `?raw`) followed by one `setProjectionHandler` call: MapLibre
  fetches it from a `blob:` URL and evaluates it with `eval`, which both CSPs
  allow (`connect-src blob:`, `'unsafe-eval'`). If upstream starts loading
  worker scripts as modules or by `importScripts`, or proj4 drops its UMD build,
  GeoJSON on a custom CRS map silently draws in the wrong place (MapLibre only
  warns). After a bump, run `tests/map-crs.test.ts` and pick a preset under
  **Settings → Map** with a GeoJSON layer on the map.
- **Map CRS fits** (`MapController.guardMapCrsFits`, issue #3516) replace
  `fitBounds` on the map instance so fits that plugin controls make directly
  (the PMTiles panel) stay on a custom CRS's tile grid. They assume MapLibre
  clamps the camera center to the grid, draws the grid 512 px wide at zoom 0
  (`cameraForMapCrsBox`), and that `fitBounds` stays an own-instance-overridable
  method that MapLibre itself does not rely on internally. The guard also covers the
  frame applied when a CRS is entered (`applyMapCrs` fits the preset's
  `bounds`), so a new preset whose box straddles its grid edge is framed on
  the clipped part. After a bump, run
  `tests/map-crs-fit.test.ts`, then on `?crs=earth-arctic` add
  `https://data.geolibre.app/knoxville_buildings.pmtiles`: the camera must stay
  on the Arctic view and Zoom to layer must explain why it cannot move.

### `mapbox-gl`

Mapbox is pinned to an exact version (3.37.1; the last version checked against
Mapbox Standard with a valid access token was 3.36.1). Keep the npm version, CDN version, and integrity
hashes together, and repeat the `e2e/mapbox-*.spec.ts` run with `MAPBOX_TOKEN`
set before taking the next upgrade.

Mapbox GL JS v2+ is proprietary, so it must never enter a build: the app loads
it from Mapbox's CDN (`packages/map/src/mapbox-gl-loader.ts`) and the npm package
is there only for types. A bump must update `MAPBOX_GL_VERSION` and both
`*_INTEGRITY` hashes in that file; `tests/mapbox-gl-loader.test.ts` computes the
expected values from the installed package and fails until they match. A
runtime import of `mapbox-gl`, direct or transitive, fails the build
(`thirdPartyLicensePlugin` in `apps/geolibre-desktop/vite.config.ts`). The
script runs under `script-src`, which lists the CDN path; the stylesheet is
fetched and inlined because `style-src` lists no external host. Playwright's
`vite preview` sends no CSP, so the e2e suite cannot catch a policy mismatch. A
`GEOLIBRE_NO_EXTERNAL_CDN=1` build refuses to load the renderer.

MapLibre and Mapbox both use a `_classRegistryKey` property, and MapLibre sets it
permanently on the global `Set` and `Error`, which stops every Mapbox tile from
loading. `apps/geolibre-desktop/vite-plugins/isolate-maplibre-registry.ts` renames
MapLibre's copy at build time. A CI run can't see this failure without a real
Mapbox token, so after a bump of either package, load a Mapbox style with one.

The Mapbox engine's plugin-layer mirror (`mirrorPluginLayerState` in
`packages/map/src/mapbox-engine.ts`) identifies a plugin's native layer by the
style's own layer object, `style.getOwnLayer(id)`, an internal, because
`map.getLayer` returns a fresh `serialize()` copy on every call.
`OwnedPaintResets` keys what GeoLibre wrote on that object, so a cleared dash
or blur resets only GeoLibre's own value. Without `getOwnLayer` nothing is
owned and dashes on plugin layers stop resetting to solid, silently;
`tests/upstream-contracts.test.ts` checks both halves in the bundle.

`MapboxEngine.readTerrainElevation` (`packages/map/src/mapbox-engine.ts`) falls
back to the private `map.transform._centerAltitude` field when querying the
current camera center with terrain enabled and `queryTerrainElevation` returns
`null` (no DEM tile loaded yet). If a Mapbox bump renames or removes
`_centerAltitude`, the guard falls through cleanly to `null` (which the status
readout editor surfaces as temporarily unavailable terrain elevation) and
`tests/mapbox-engine.test.ts` covers both paths.

### `@deck.gl/mapbox` and `@deck.gl/maplibre`

`bridgeArcgisDeckControl` (`packages/plugins/src/plugins/arcgis-deck/control-adapter.ts`)
reads each overlay's private `_props` field so ArcGIS can transfer its initial
layers into a native `ArcgisDeckOverlay` without mounting the MapLibre control.
The cast hides upstream changes from TypeScript. After either deck.gl package is
bumped, run `tests/arcgis-control-adapters.test.ts` and confirm the overlay still
exposes `_props` with the initial `DeckProps` object.

`followMapProjection` (`packages/plugins/src/plugins/shared-deck-overlay.ts`)
calls `MapboxOverlay.setProps({})` when the map switches between the globe and
the flat map, so that deck.gl picks its view again: MapLibre's `setProjection`
fires no `styledata`, the only map event on which an interleaved overlay looks up
the projection. `tests/shared-deck-overlay-projection.test.ts` runs the real
overlay and fails if empty props stop doing that. Once a deck.gl release follows
`projectiontransition` itself (visgl/deck.gl#11549), the helper can go.

### `@deck.gl/core` and `@deck.gl/layers` — small city models drawn in meters

`packages/plugins/src/plugins/deckgl-viz/local-frame.ts` inverts how deck.gl
places `meter-offsets` positions (`unitsPerMeter` and the second-order
`unitsPerMeter2` of `getDistanceScales`), and `elevation.ts` gives the layer a
second id because `SolidPolygonLayer` chooses its preprojection only when it is
created. After bumping deck.gl, run `tests/city-local-frame.test.ts`: it places
offsets with `addMetersToLngLat` and imports the unexported
`@deck.gl/layers/dist/solid-polygon-layer/polygon.js`, so a moved file fails it
at the import.

### `@deck.gl/core` and `@deck.gl/layers` — large layers on the globe

`getGlobeSurfaceExtension` (`packages/plugins/src/plugins/shared-deck-overlay.ts`)
adds GLSL to the deck.gl layers that draw files of more than 50,000 features.
MapLibre writes the globe's surface into the depth buffer, and deck.gl features
on the ground tie with it, so many of them went missing below zoom 12. The GLSL
reads names from deck.gl's `project` shader module and the position each layer
passes to `DECKGL_FILTER_GL_POSITION`. If one is renamed, the shader no longer
compiles and these layers draw nothing.

The layers take the front half of the depth range, so on the globe below zoom 12
nothing written at its true depth can hide them. They write no depth there, or
they would hide the 3D blocks and deck.gl models drawn above them. The extension
turns that off in its `draw` hook, so deck.gl has to call the hook after it sets
the parameters of a layer's models, and before it draws them.

After bumping deck.gl, run `tests/upstream-contracts.test.ts`, which looks for
those names, `tests/geoarrow-deck-layer.test.ts`, which has deck.gl call the
hook, and `e2e/large-layer-globe.spec.ts`, which draws such layers. CI runs the
last one every night, and on a pull request only with the `full-e2e` label. To
see whether upstream has fixed this, drop the extension and compare zoom 7 to 12
on the globe on a real graphics card: the software renderer the browser tests
use only lost features above zoom 11.

### `@deck.gl/mesh-layers` and `@luma.gl/webgl` — aircraft model hand-over

`maplibre-route-animation.ts` keeps a simple mesh on the map until deck.gl can
draw the detailed aircraft. It learns that from three things: `ScenegraphLayer`
calls its `onFirstDraw` prop on the first draw after a model has loaded,
`getModels()` returns the layer's `state.models`, which is emptied when the layer
is dropped, and each model's `pipeline.linkStatus` ends at `success`. If one of
them changes, the mesh stays drawn over the detailed model.
`tests/upstream-contracts.test.ts` looks for them in the published packages.

### `@loaders.gl/tiles` (via `@deck.gl/geo-layers`) — tile cache cap

`applyThreeDTilesTilesetMemoryLimit` (`packages/plugins/src/plugins/arcgis-i3s-tiles.ts`)
works around `Tileset3D` trimming its tile cache against a `maximumMemoryUsage`
field it never copies from the load options, so the cap stays at 32 MB and
every camera move evicts the tiles just drawn (issue #2560). The same PR turned
`memoryAdjustedScreenSpaceError` off because it ratchets the level of detail
down once that cache fills. After bumping deck.gl or loaders.gl, run
`tests/arcgis-i3s-tiles.test.ts`: its real-`Tileset3D` case fails if the field
is renamed or no longer starts at 32 MB. If upstream starts honouring the
option, the helper can go.

### `@loaders.gl/i3s` — token sent unencoded

The I3S loader appends `?token=` and the token as they are to the requests it
builds (node pages, a legacy layer's root node, textures), while `Tileset3D`
encodes the token it adds to the rest, so a token with a `+`, `&`, `#` or `%`
reached the server changed. `i3sResourceFetch`
(`packages/plugins/src/plugins/arcgis-i3s-tiles.ts`) encodes it where the loader
appends it, at the URL's end only, since `Tileset3D`'s encoded token can start
with the raw one. After bumping deck.gl or loaders.gl, run
`tests/arcgis-i3s-tiles.test.ts`: its scene drift guards have the real loader
request node pages, a legacy layer's root node and a tile's texture, and fail
if it puts the token anywhere else on those requests or stops appending it. If
upstream starts encoding the token, the rewrite has nothing left to change and
can go.

### `@deck.gl/geo-layers` — I3S mesh layer replaced

deck.gl's `Tile3DLayer` draws ArcGIS I3S nodes with its own `MeshLayer`, which
shades them through luma.gl's PBR material module. From deck.gl 9.4 / luma.gl
9.4 that draws nothing on WebGL (every fragment transparent, no error), so no
I3S scene layer rendered from the 9.3 → 9.4 bump (#2395) until GeoLibre
replaced the layer. `packages/plugins/src/plugins/i3s-mesh-layer.ts` is deck.gl
9.3's I3S mesh layer without the PBR module, passed to `Tile3DLayer` as
`_subLayerProps.mesh.type` in `arcgis-i3s-tiles.ts`.

After bumping deck.gl or luma.gl, load **Add data → 3D Tiles layer → Load sample
data → San Francisco Buildings (ArcGIS I3S)** on the Positron background (Liberty
draws its own 3D buildings, which look like I3S ones) and check the textured
buildings draw. To see whether upstream fixed its layer, drop the
`_subLayerProps` override and check again; if it draws, delete
`i3s-mesh-layer.ts`.

### `@maplibre/maplibre-gl-style-spec`

`propertySpecFor` (`packages/core/src/expressions.ts`) fabricates the
**unexported** `StylePropertySpecification` shape that `createExpression` uses for
expected-result-type enforcement (the Expression Builder's filter → boolean /
color checks). The cast hides any contract change from the compiler, so run the
frontend suite — the "enforces an expected result type" test in
`tests/expressions.test.ts` fails if the shape stops being honored.

`cssColor` (`packages/map/src/feature-style.ts`) turns the `Color`
object a compiled colour expression evaluates to into CSS by reading its
`toString()` and accepting an `rgba(` or `#` prefix. That format is how the
spec's `Color` happens to print, not a documented contract: if a bump changes
it, the globe silently paints every classified feature the flat fallback colour
rather than failing. The "classifies by a categorical field" test in
`tests/cesium-feature-style.test.ts` goes through a real compiled expression,
so run the frontend suite after a bump and re-verify a categorized layer on the
globe.

`SPEC_DEFAULT_COLOR` (`packages/map/src/mapbox-style-import.ts`) mirrors the
spec's `default` for `fill-color`, `line-color` and `circle-color` — `#000000`
for all three — which is the colour a stacked class layer naming none is
imported as.
It is hard-coded rather than read from the spec because `@geolibre/map` is a
published package and does not depend on it (only `packages/core` does). The
frontend suite guards both directions: a test in
`tests/mapbox-style-import.test.ts` asserts the spec still says
`SPEC_DEFAULT_COLOR`, and the behavioural tests beside it assert an imported
colourless class renders that colour, so a change to either side fails.

`COLOR_OVERRIDING_PAINT` in the same file mirrors the other half of that
lookup: the paint properties that draw the feature themselves, so that the
colour default does not apply. The spec encodes it as `line-color`'s
`requires: [{ "!": "line-pattern" }]`, which the same test asserts. `fill-pattern`
and `line-gradient` are listed for the same reason but the spec does not encode
it, so only the `line-pattern` entry is a mirror a test can guard; the other two
rest on how MapLibre renders them. A class using any of them is not imported as
black — it declines the stack.

### Web Services control packages (`packages/plugins/package.json`)

- **Docked panel DOM bridge.** `dockable-map-control.ts` adapts
  `maplibre-gl-fema-wms`, `maplibre-gl-nasa-earthdata`,
  `maplibre-gl-enviroatlas`, and `maplibre-gl-national-map` by calling the
  control lifecycle directly and moving the panel element that `onAdd()`
  appends to the map container into GeoLibre's native right-panel host. Vantor
  returns a wrapper instead, so the bridge selects its `.vantor-panel`
  descendant. The scoped CSS in `index.css` mirrors each package's panel,
  header, toggle, close, and resize-handle class names;
  `tests/upstream-contracts.test.ts` lists them per package and fails when a
  package stops rendering one (or `index.css` stops styling it). After bumping
  any of these packages, activate every migrated Web Services plugin and verify that
  its catalog renders, resizing the GeoLibre dock preserves the content, and
  no vendor panel remains under the map container.
- **NASA Earthdata panel Add date fallback.** GeoLibre turns on the control's
  `defaultDateFallback` option (0.2.0+), so a panel Add of a time-enabled layer
  probes the zoom-0 tile at its default date and adds the newest earlier date
  with imagery (#3259). This used to be a GeoLibre wrapper around the
  instance's `addLayer`. The probe's behaviour (de-duplicating a repeat Add,
  passing adds with a `date` or `key` straight through, adding nothing after
  `onRemove`, which deactivating the plugin runs) is upstream's and tested
  there; `tests/nasa-earthdata-options.test.ts` checks GeoLibre turns it on.

### `maplibre-gl-components` (`packages/plugins/package.json`)

- **`MAP_PANEL_SELECTOR`**
  (`apps/geolibre-desktop/src/components/layout/RecordVideoDialog.tsx`) mirrors
  the **rendered** control class names — `maplibre-gl-html-control`,
  `maplibre-gl-legend`, `maplibre-gl-colorbar` — so Record Video's "Include map
  panels" option can rasterize those on-map overlays into the recording. These are
  the display elements, deliberately **not** the `*-gui-control` authoring
  editors. If a class drifts, the option silently stops burning that panel into
  the video (or the checkbox never appears) with no build error;
  `tests/upstream-contracts.test.ts` fails instead.
- **The PMTiles control's layer ids** (`pmtilesControlLayerId` /
  `pmtilesIdsForSourceLayers` / `pmtilesIdNamesSourceLayer`,
  `packages/map/src/pmtiles-layer.ts`, read from `layer-sync.ts` and
  `packages/plugins/src/plugins/components/pmtiles.ts`) mirror an unexported fact
  about `PMTilesLayerControl`: it names its MapLibre layers
  `${sourceId}-${name}-${kind}` from the **raw** source-layer name, where
  `pmtilesVectorLayerId` percent-encodes it. The two agree for every name needing
  no encoding, so a store layer carrying the control's own ids — the archive kept
  whole, or a split part, which keeps the ids naming its own source layer — is
  recognised under the encoded scheme alone until a name holds a `/`, a space or
  non-ASCII. Then `layer-sync` decides the source layer has no native layer and
  adds a **second** fill/line/circle trio on top of the control's: drawn twice,
  and only the control's copy answers the panel. Both schemes are therefore
  matched, and only ids naming a source layer the store actually holds are kept.

  What the user **ticked** is deliberately _not_ inferred from those ids:
  `selectedSourceLayers` is a documented field of the exported
  `PMTilesLayerControlState` handed to every handler, so `pmtilesLayerOptions`
  reads it and the compiler checks it — the rules for a stale selection, and for
  the archive ids the control reuses across a panel close, are written at that
  function and at `addPMTilesArchive`. A reused id is the one case GeoLibre cannot
  repair: two archives then name one MapLibre source, the first to sync wins it
  and the other draws nothing, so `addPMTilesArchive` warns rather than pretending
  otherwise — while an archive that takes a layer over outright is drawn
  correctly, keeping the name, folder and styling of the one it replaced.
  `tests/pmtiles-control-contract.test.ts` drives a **real** control against a
  real archive, through the real `layeradd` handler into the store, and fails if
  the id scheme moves or the selection stops reaching the handler.

- **Line decorations on a PMTiles archive.** Flow arrows on a vector archive
  are a GeoLibre-owned symbol layer on the control's source, and MapLibre
  refuses to remove a source a style layer still reads. Since 0.32 every way
  the control drops an archive removes the other style layers reading its
  source first, so GeoLibre no longer wraps the private `_removeLayer`.
  `tests/pmtiles-control-contract.test.ts` drives the real control on
  MapLibre- and Mapbox-shaped maps and fails if the decoration strands the
  source again.

- **The AddVectorControl's layer id rule** (`upstreamUrlLayerId` /
  `flatGeobufLayerName`, `packages/plugins/src/plugins/components/flatgeobuf.ts`)
  mirrors how the FlatGeobuf panel's `AddVectorControl` names a layer: the
  trimmed Layer Name field, else the URL's last path segment without its
  extension, else a generated `addvec-*` id. The typed name is not on
  `AddVectorLayerInfo`, so GeoLibre reads it from the field and, failing that,
  from an id that is not the URL-derived one. If the rule drifts, a typed name
  still wins while the field holds it, but a URL-named layer shows its raw id
  (undecoded) instead of the file name. `tests/flatgeobuf-layer-name.test.ts`
  uses a fake control, so after a bump add a FlatGeobuf URL with and without a
  Layer Name and check the Layers panel.
- **The MeasureControl's panel and source id** come from its public
  `getPanelElement()` and `getSourceId()` (0.32+), read through
  `measurePanelElement` / `measureSourceId`
  (`packages/plugins/src/plugins/terrain-measure.ts`): the panel carries
  GeoLibre's Terrain (3D)/heading sections and the resize styling, and the
  source id is how `lidar-measure-mirror.ts` finds the geometry it redraws
  above a LiDAR point cloud (#2533). Since 0.32 the control also re-adds its
  measured line and polygon on `style.load` itself, which GeoLibre used to
  heal after a basemap swap (#3471). After a bump, still confirm the Terrain
  section appears, a measured line shows inside a point cloud, and a measured
  line survives a basemap change.
- **The measure paint** (`MEASURE_LINE_COLOR`/`MEASURE_LINE_WIDTH`/
  `MEASURE_FILL_COLOR`, `packages/plugins/src/plugins/lidar-measure-mirror.ts`)
  is passed to the control explicitly rather than left to its defaults, because
  the deck.gl mirror has to repaint the same geometry in the same colour. Change
  one form and change the RGBA twin beside it;
  `tests/lidar-measure-mirror.test.ts` asserts the pair agrees.
- **Theme defaults for GUI-created overlays** (`themeHtmlControlOutputs`,
  `themeLegendControlOutputs`, `themeColorbarControlOutputs` in
  `packages/plugins/src/plugins/components/{html,legend,colorbar}.ts`) call
  each GUI control's public `setOutputStyle` (0.32+) with
  `GEOLIBRE_GUI_OUTPUT_STYLE` (`var(--geolibre-bg)` / `var(--geolibre-fg)`),
  so the on-map legend/colorbar/HTML surfaces follow the app theme; the GUI
  constructor's `backgroundColor`/`fontColor` options only style the editor
  panel. `createComponentsControl` (`maplibre-components.ts`) applies the same
  to the ControlGrid's internally created children, and still wraps each
  child's `onAdd` to add the standalone `geolibre-*` theme class plus
  `geolibre-grid-child`. After a bump, toggle the app theme with a legend,
  colorbar and HTML overlay on the map, from both the Controls menu and the
  Components grid.
- **Theme overrides in `index.css`** assume the component/Layer
  Control/Street View stylesheets may load **after** `index.css` (they arrive
  with lazily imported chunks), so a same-specificity override loses. Overrides
  of single-class vendor rules are prefixed with `html` to win regardless of
  order; keep that when adding new ones.
- **The Zarr layer popup table class** (`maplibre-gl-zarr-layer-popup-table`)
  is re-themed in `index.css`: upstream hardcodes `#555`/`#333` cell text and
  `#eee` row rules for a white popup, which is near-invisible on the dark
  popover. `tests/upstream-contracts.test.ts` checks the class still ships;
  after a bump, click a Zarr layer in dark mode and confirm the popup reads.
- **The PMTiles feature-picking popup classes** (`maplibre-gl-pmtiles-popup*`)
  are re-themed in `index.css` the same way: upstream hardcodes a white table
  with a `#f0f0f0` header. `tests/upstream-contracts.test.ts` checks the
  classes still ship; after a bump, enable feature picking on a PMTiles layer,
  click a feature in dark mode and confirm the table follows the theme.

### `maplibre-gl-basemap-control` (`packages/plugins/package.json`)

`BASEMAP_PANEL_SELECTOR` / `BASEMAP_ROW_SELECTOR` / `BASEMAP_ROW_ID_ATTR`
(`packages/plugins/src/plugins/basemap-thumbnails.ts`) copy the DOM names the
control renders and exports (0.15.0 and later): `.basemap-control-panel`,
`.basemap-control-result` and `data-basemap-id`, which the Basemaps panel's
thumbnails hook into to find rows and join each one back to its catalog entry.
They stay copies so the thumbnails module does not pull the control's chunk;
a renamed class would fail nothing at build time, so
`tests/basemap-thumbnails.test.ts` compares them with the package's exports and
builds a real control to assert its rendered panel.

The same file's `hasUnresolvedPlaceholder` deliberately matches the **complement**
of the tile tokens it substitutes rather than mirroring that package's credential
placeholders (`{api-key}`, `{aws-region}`), so a new provider's placeholder is
skipped instead of being fetched literally. Keep it that way rather than
enumerating placeholder names.

`isTransparentBasemapOverlay` (`packages/core/src/basemap-overlays.ts`) names the
catalog's transparent overlays by category (`Labels`, `Traffic`, `Transport`) and
by provider (`waymarkedtrails`), because the catalog has no opacity flag. A
raster it misses counts as an opaque cover at full opacity: the MapLibre map
hides the style's 3D buildings, labels, circles and heatmaps beneath it
(`computeBasemapOcclusion`, #3874, #781), and the Maptoolkit logo hides over a
Maptoolkit style that still shows. A full basemap it matches by mistake brings
#3874 and #781 back under that basemap: the hidden buildings stay in the depth
buffer and clip later 3D layers, and with terrain on the labels show through the
raster at high zoom.

`tests/basemap-overlays.test.ts` checks the list against the installed catalog
in both directions:

- Every raster the catalog marks as an overlay must match. The marks are the
  `overlay` tag, a Google overlay session, and a description that calls the
  tiles transparent.
- Every raster that matches must carry the `overlay` tag or a Google overlay
  session, or be on the test's `UNMARKED_OVERLAYS`, the overlays checked by
  hand. A description doesn't count here, because a full basemap's could call
  something transparent. A new untagged raster in the listed categories fails
  until someone looks at its tiles, then lists it or changes the check.
- Every id on `UNMARKED_OVERLAYS` must still be in the catalog, matched and
  untagged. An untagged overlay moved to another category fails here.

The test can't see an unmarked overlay outside the listed categories, so after
a bump, look for those by hand.

### `maplibre-gl-vector` (`packages/plugins/package.json`)

`MAX_VECTOR_BYTES` (`packages/plugins/src/plugins/remote-file-formats.ts`) copies
`MAX_REMOTE_FILE_BYTES`, which that package exports from 0.12.0 (2 GiB:
DuckDB-WASM holds remote file sizes in 32 bits). It stays a copy so the browse
panels never import the control's chunk. If it drifts, the remote-browse panels
(Source Cooperative, Hugging Face) silently block GeoParquet the engine could
now open, or offer an Add that is certain to fail. Updating the constant is
enough: the limit the user is shown is rendered from it, not written into the
copy. `tests/upstream-contracts.test.ts` compares it with the export.

`remote-file-formats.ts` is the **single** home for this and the other
format/reader/size rules those panels share — a per-panel copy would miss this
check, so add new browse panels against that module rather than duplicating it
(`source-coop-api.ts` re-exports it under its own names for compatibility).

Adoption (`adoptVectorControlLayers` in `vector-layer-sync.ts`, #2715) hands the
control's small GeoJSON-mode layers to GeoLibre, and leans on three things the
package documents as API since 0.12.0. `getLayerGeoJSON` must return the whole
collection for a `renderMode: "geojson"`, `ingestMode: "table"` layer. `removeLayer` must drop
the layer's DuckDB table as well as its map source, or adoption keeps two copies
of the data (the drop is asynchronous and unreported). And `KML_ICON_PROPERTY`
copies the exported `KML_ICON_URL_PROPERTY`, the feature property the control's
KML/KMZ icon layer filters on (`__geolibre_kml_icon_url`); a layer carrying it
stays with the control, so a rename upstream would adopt KML layers and drop
their icons. Re-check all three on a bump (the contract test compares
`KML_ICON_PROPERTY` with the export).

### `maplibre-gl-vector` and `maplibre-gl-raster` — drop-zone hover colors

On hover and drag-over, both packages color the drop zone's label with the
accent over a 12% tint of that same accent, which misses WCAG AA's 4.5:1 in 8
of GeoLibre's 10 theme and mode pairs (axe measures 4.36:1 for the default
blue in light mode; violet in dark mode is about 2.1:1). Two scoped rules in
`apps/geolibre-desktop/src/index.css` keep the label in the panel's text color
(`--vc-text`, `--mlr-text`) instead, and the accent border and tint still show
the state. They select the panel
(`.vector-control-panel`, `.mlr-control-panel`, which GeoLibre also tags with
`geolibre-vector-panel` and `geolibre-raster-panel`), the drop zone
(`.vector-control-dropzone`, `.mlr-drop-zone`) and the `dragover` class each
package adds to the drop zone during a drag. They also rely on the label taking
its color from the drop zone itself: the raster label is the drop zone's own
text, and the vector label a plain `span` that inherits it. At runtime a rename
fails nothing; the label just goes back to accent on tint.
`tests/upstream-contracts.test.ts` checks the published scripts for the class
names and the `dragover` toggle. The nightly "Add Data drop zones on hover and
drag-over" test in `e2e/a11y-screens.spec.ts` hovers and drags over both drop
zones and runs axe, which also catches a label colored on a child element. Run
it after a bump with
`npm run test:e2e:features -- e2e/a11y-screens.spec.ts -g "drop zones"`.

### `maplibre-gl-lidar` (`packages/plugins/package.json`) — half checked by the compiler

`watchLidarTileOpens` (`packages/plugins/src/plugins/lidar-tiles.ts`) wraps the
control's private `_openTile(setId, tileId, tile, pointBudget)` to report tiles
of a tile set that fail to open, because the `loaderror` event names neither the
set nor the tile. A rename or a new argument order costs the warning, silently.
`tests/upstream-contracts.test.ts` checks the method still exists; check its
arguments on a bump.

The space-effects engine raises the MapLibre canvas to `z-index: 4` so its
starfield canvases can sit underneath. That package renders point clouds into an
**overlaid** deck.gl canvas which it parks in the canvas container, directly
after the map canvas, tagged `DECK_CANVAS_CLASS`
(`maplibre-gl-lidar-canvas`). `effectsOverlayCss()`
(`packages/plugins/src/plugins/maplibre-effects.ts`) hands that wrapper the
canvas's own z-index. Drop the rule and the wrapper falls below the raised
canvas, hiding the point cloud outright; drop the re-parenting upstream and the
wrapper goes back to covering the Measure/Colorbar/Legend/HTML/Bookmark panels
(#2530).

`lidar-measure-mirror.ts` draws the Measure tool's line/polygon into that same
overlay (`LidarControl.getDeckOverlay()`) with `depthTest: false`, the trick the
plugin's own cross-section line uses to sit above the points. The Measure and
LiDAR modules are in the first view, so deck.gl loads only once both panels are
open. The line is added with `addLayer(id, layer, { overlay: true })` (0.21+),
which draws it after every point cloud chunk, including chunks that stream in
later; the point cloud annotator's highlight, box and vector layers use the same
flag. One thing is not compiler checked: the geometry is read from the
MapLibre/Mapbox `geojson` source's `_data` field, since neither library exposes a
public reader. Losing it costs only the mirror — the measured line goes back to
being hidden inside the cloud, which is what #2533 was.
`tests/upstream-contracts.test.ts` checks both shapes against the real libraries
(a real MapLibre `GeoJSONSource`, and the mapbox-gl bundle's `setData`).

The **class** is a hand-kept copy of the package's `DECK_CANVAS_CLASS`, not an
import: `maplibre-gl-lidar` builds into its own lazy chunk, and importing even
this one string would pull that chunk onto the startup path.
`tests/effects-settings.test.ts` builds its expected selector from the package
export, so a rename upstream fails `npm run test:frontend`. The **placement**
is not visible to the compiler, so
`e2e/lidar-canvas-stacking.spec.ts` mounts the real control and asserts the
resulting DOM order and z-indices — run it on a bump
(`npx playwright test e2e/lidar-canvas-stacking.spec.ts --project=features`).

The point cloud annotator's **Full detail in view** calls `loadRegion` /
`clearPinnedRegion` (0.20+) and decides whether a cloud qualifies without an
upstream flag: a streamed COPC is one whose source contains `.copc.` and whose
`nodeRanges` carry octree keys rather than `"file"`
(`canLoadFullDetail` in `point-cloud-annotation/index.ts`). Its saved labels
also assume a pinned region's nodes keep their octree keys, so a bump that
changes node keys or pinning semantics must rerun
`e2e/point-cloud-annotation.spec.ts` ("loads the view at full detail").

The annotator's label encoding (delta-varint point index, then a class byte or a
varint instance id, raw DEFLATE, base64; `label-store.ts`) is decoded in three
places the compiler cannot link: `geolibre.project` (Python reader),
`geolibre.pointcloud` (pre-labels and labelled-file rewrites) and the embedded
job script in `backend/geolibre_server/geolibre_server/app/pointcloud.py`
(`/pointcloud/apply-labels`, which runs on the conversion runtime and cannot
import the Python package). Their tests share app-encoded fixtures
(`Y2BkWcP0ahHLfyDgBwA=` for instance ids), so a change to the format must update
all three and the fixtures together. The COPC node order they rebuild from the
hierarchy (data nodes sorted by chunk offset) must match the order
maplibre-gl-lidar's `nodeRanges` index points within a node.

The `?data=` LiDAR deep link leans on two more things the compiler cannot see.
`isStreamedLidarUrl` (`apps/geolibre-desktop/src/lib/data-url.ts`) copies the
package's exported `isStreamedPointCloudUrl` (0.22.0 and later), which
`LidarControl.loadPointCloud` routes through (an `/ept.json` suffix, a
`.vpc` file or a `.copc.` in an http(s) URL streams; anything else downloads whole), so that only
whole downloads get the size check. It stays a copy to keep the lidar chunk off
the startup path. If upstream changes that routing, update the copy, or a
streamed file gets a needless size check and a downloaded one skips it. Note
that a COPC stream that fails falls back to a whole download, which then skips
the size check. `addLidarLayerFromUrl` also relies on `load` firing, and adding
the store layer, before `loadPointCloud` resolves; it throws if not.
`tests/lidar-url-layer.test.ts` pins the GeoLibre side of both, and
`tests/upstream-contracts.test.ts` compares the copy with
`isStreamedPointCloudUrl` over a set of URLs.

The point cloud annotator (`packages/plugins/src/plugins/point-cloud-annotation/`)
edits the control's loaded points through the point-editing API the package
added in 0.18 (`getPointCloudData`, `refreshPointColors`, `getRenderSettings`,
`pauseStreaming`/`resumeStreaming`, `isStreamingLoading`,
`DeckOverlay.getViewport`), all called from `lidar-access.ts`. Two things are not
compiler checked. Edits write into the arrays `getPointCloudData` returns, which
relies on them being the buffers the layers render from (for a streamed cloud,
views of the loader's buffers). Saved labels are keyed by `nodeRanges`
(`(node key, index - start)`), so a change in how the loaders order a node's
points would silently re-apply labels to the wrong points. `ASPRS_CLASSES` in
`classes.ts` hand-mirrors the package's `CLASSIFICATION_COLORS` (exported since
0.22.0, kept as a copy for the same startup reason);
`tests/point-cloud-annotation.test.ts` reads the real colours back through
`ColorSchemeProcessor` and fails on drift. Run
`npx playwright test e2e/point-cloud-annotation.spec.ts --project=features` on
a bump.

### `maplibre-gl-layer-control` (`packages/map/package.json`)

`packages/map/src/layer-control-host.ts` drives the on-map layer control
through its public API only (0.19.0 and later): the `basemapLayerIds` option
when there is no fetchable basemap style URL, `setLayerState` to mirror store
visibility, opacity and names into the built panel (and to add the Background
row on styles with no root basemap layers), `setLayerOrder` to put the panel
back after a reorder the store refused, and `isCollapsed` so a rebuild remounts
an open control open. The compiler checks all of it. Rebuild semantics are not
visible to it, so still drive the control in the app on a bump: toggle a
grouped layer, reorder inside a group, and hide a group.

`index.css` also hides the control's own toggle icon and paints Lucide's
`layers` glyph on its `.layer-control-icon` span, as it does for MapLibre's and
Mapbox's built-in control icons (`tests/map-control-icons.test.ts` checks the
span and the upstream class names).

### `maplibre-gl-splat` (`packages/plugins/package.json`)

`packages/plugins/src/plugins/components/splatting.ts` drives
`GaussianSplatControl` through its public API only (0.3.0 and later): the
`isIdReserved` option keeps generated `splat-N` / `model-N` ids off layers
already in the store, a restore reloads each saved layer with
`loadSplat`/`loadModel` under its saved `id` and placement with `flyTo: false`,
the `splatload`/`modelload` events' `placement` is written onto the store layer
so a restore can put the asset back, and `hide`/`show` keep a control mounted
only for a restore out of sight. The compiler checks all of it;
`tests/splatting-restore.test.ts` drives a fake with that API. After a bump,
load a splat, save and reopen the project, and check it comes back in place.

Because `maplibre-gl-splat`'s `sampleData` dropdown only writes the URL input,
`bindSamplePresetSync` / `applySplattingSamplePlacement` in `splatting.ts`
listens (capture phase) on the control container for clicks on
`.splat-sample-option` buttons, looks up the preset by `option.title`, and
populates the `Lng`/`Lat`/`Alt` (`placeholder`), `X`/`Y`/`Z` (`span` label),
and `Scale` numeric inputs via `input` events. `tests/upstream-contracts.test.ts`
checks those selectors and listeners against the published bundle; if a bump
adds native per-sample placement to `sampleData`, drop the DOM sync.

### `maplibre-gl-geo-editor` — edit mode names

`GEO_EDITOR_OPTIONS.editModes` in
`packages/plugins/src/plugins/maplibre-geo-editor.ts` lists the toolbar's edit
tools by the package's mode names, including `delete_ring` (Delete Ring, #3756,
added in 0.12.0). The control skips a name it does not know, so a bump that
renames or drops a mode just loses that button with no error.
`tests/upstream-contracts.test.ts` checks the published bundle for
`delete_ring`. If it fails, find the mode's new name in the package's
`EditMode` type and update both the list and that test's pattern, or drop
both if upstream removed the mode.

### `maplibre-gl-geo-editor` — undo/redo keys

`useUndoRedoShortcuts` (`apps/geolibre-desktop/src/hooks/`) skips a
Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z or Ctrl+Y that is already `defaultPrevented`
(#3891). That relies on two things the package does, neither checked by
the compiler: its keydown handler is on `document`, so it runs before the
app's `window` listener, and since 0.12.2 it calls `preventDefault()` only
when its own `undo()`/`redo()` acted. If a bump moves the listener to
`window`, the app undo runs too and reverts the restored feature. If it
prevents the key unconditionally again, app undo stops working whenever
the editor is open. `tests/upstream-contracts.test.ts` checks both in the
published bundle. On a bump, still delete a selected sketch, press Ctrl+Z,
and confirm it comes back and the app history is untouched.

### `maplibre-gl-geo-editor` — tool shortcut keys

Since 0.13.0 the editor binds a bare key to each tool while its toolbar is
open, and its `document` keydown handler calls `preventDefault()` on a match.
`useGlobalShortcuts` skips an event that is already `defaultPrevented`, so a
tool key equal to an app bare-letter command shortcut (plain R and U reset the
camera, as does N; see `toolbar-commands.ts`) silently stops that command
while the editor is open. `GEO_EDITOR_TOOL_SHORTCUTS` in
`packages/plugins/src/plugins/maplibre-geo-editor.ts` moves Rectangle and
Union to Shift+R and Shift+U, and its `onShortcutsChange` handler puts them
back after the help panel's "Reset defaults", which reloads upstream defaults
without the `toolShortcuts` option. `tests/upstream-contracts.test.ts` reads
each mode's `defaultShortcut` from the published bundle, applies those
overrides, fails if an enabled tool lands on an app shortcut or is missing
from the parsed catalog, and checks that a reset is undone. If it fails,
add an override for that tool. If it cannot find the `mode` /
`defaultShortcut` pairs, find where the bump moved the defaults and update
the test's pattern.

### `@geoman-io/maplibre-geoman-free` (`packages/plugins/package.json`) — change-mode and shape-marker internals

Geoman's change mode removes a vertex on right-click, but only for LineString,
Polygon and MultiPolygon. `installGeomanActionPatches` in
`packages/plugins/src/plugins/maplibre-geo-editor.ts` adds MultiLineString
(discussion #2750). It hooks `geoman.actionInstances` and wraps the
`edit__change` action's `cutVertex`, reading the `featureData` / `markerData`
payload and calling `fireFeatureUpdatedEvent`. None of that is checked by the
compiler. `patch-package` is no help here: the app loads the nested copies
under `packages/plugins` and `apps/geolibre-desktop`, not the root one.

If a bump renames the action key or those members, the wrapper silently stops
applying and MultiLineString vertices go back to logging
`EditChange.cutVertex: feature not updated`. `tests/upstream-contracts.test.ts`
checks the hook points in both nested copies' `dist/maplibre-geoman.es.js`
(text only: Geoman cannot be built without a live map). On a bump, still
right-click a MultiLineString vertex in Edit mode. If upstream adds MultiLineString support, delete the
wrapper.

The same hook fixes edge-marker placement (#3382). Geoman's shape-markers
helper (`helper__shape_markers`) puts each edge's "add a vertex" marker at
`getSegmentMiddlePosition`, which unprojects the midpoint of the two ends'
screen positions once, at the camera an edit starts with. On a zoomed-out
globe that strews the markers away from their edges. The hook overrides
`getSegmentMiddlePosition` on the helper instance with
`mercatorSegmentMidpoint` (`geo-editor-geometry.ts`) and must return
`{ coordinate, path }` with the path built as Geoman builds it (the start's
path ending in `-1`), since `insertVertex` splices at the edge end's path. The
helper has to be registered before `startAction()` builds the markers, or the
first set keeps Geoman's placement. `tests/upstream-contracts.test.ts` checks
these hook points too. On a bump, still open Edit geometry on a world layer
(the countries Parquet sample) zoomed out on the globe, zoom in, and check the
small midpoint markers sit on their edges. If upstream computes the midpoint
from coordinates, delete the override.

### `@carbonplan/zarr-layer` — private `minZoom`

The Dynamical plugin draws its regional datasets (analyses and ensembles, which
pack long time series into each chunk) only from a minimum zoom, so a zoomed-out
view cannot read gigabytes. MapLibre's layer zoom range covers every render, but
zarr-layer also fetches once while it initializes, gated on its own private
`minZoom` field (set from the constructor's `minzoom`, read by
`isZoomInRange`). The Zarr control does not forward `minzoom`, so
`applyRegionalZoomRange` in `packages/plugins/src/plugins/maplibre-dynamical.ts`
writes the field on the live layer, guarded by a type check. If upstream renames
it the write silently stops, and only that first fetch loses its gate (the panel
also jumps the map to the minimum zoom before adding, which covers the common
case). `tests/upstream-contracts.test.ts` checks the field and its use; on a
bump, check whether the Zarr control now forwards `minzoom` so the write can go.

### `@carbonplan/zarr-layer`: private lifecycle fields

A basemap change drops the Zarr custom layer from MapLibre's style without
calling its `onRemove`, so `reattachZarrLayer` in
`packages/plugins/src/plugins/components/zarr.ts` adds the live `ZarrLayer` back
and suppresses `onAdd` for that one call. It reads the layer's private `map`,
`initPromise` and `isRemoved` fields and calls its private `invalidate()`. If
upstream renames `map` or `initPromise`, `onAdd` runs a second time and leaks
WebGL resources and map listeners. `tests/upstream-contracts.test.ts` checks the
fields; on a bump, also change the basemap with a Zarr layer on the map and
check that it stays drawn.

### `@carbonplan/zarr-layer`: private coordinate cache and 0.13 selector semantics

The Zarr Time Slider binding and bare-number selector resolution need the
store's non-spatial coordinate values. From 0.13, zarr-layer keeps cached
coordinates on its private `regionRenderer.dimensionValues` (and fills it only
for dimensions queried by value) and exposes the opened zarrita store on
`zarrStore.store` and the dimension table on `regionRenderer.dimIndices`
(#4100, #4108). `readZarrDimensionValues` in
`packages/plugins/src/plugins/components/zarr.ts` reads the renderer cache when
every non-spatial dimension is present and otherwise reads the missing
coordinates from `zarrStore.store` via `readNativeZarrDimensions`.
`tests/zarr-time-axis.test.ts` checks that `ZarrLayer` still keeps
`regionRenderer` and `zarrStore` and that the published bundle still defines
`dimensionValues`, `dimIndices`, and `this.store =`.

Because 0.13 reads a bare number in a selector as a coordinate value and throws
`SelectorResolutionError` when nothing matches, GeoLibre writes
`{ selected: n, type: "index" }` (`zarrIndexSelector` in `@geolibre/core`)
wherever it means an index, and `resolveZarrSelector` resolves bare numbers from
older saved projects, programmatic callers, and the Zarr panel's Selector (JSON)
box (matching a coordinate value first, otherwise rewriting an in-range integer
to explicit index form).

### `zarr-cesium` (`packages/map/package.json`) — private internals

`packages/map/src/cesium-zarr-imagery.ts` draws Zarr layers on the globe and
relies on two things zarr-cesium does not export as API:

- `ZarrLayerProvider` only honours named matplotlib colormaps (its documented
  `colorScale` option is still not forwarded in 0.4.4), so GeoLibre writes the layer's
  ramp to the provider's private `source.colorScale.colors` and calls
  `source.updateColormapTexture()`. If those move, the globe draws the default
  ramp and logs one warning.
- `ZARR_DIMENSION_ALIASES` mirrors zarr-maps-tiling's `DIMENSION_ALIASES_DEFAULT`
  (the names it files under `time` / `elevation`). Drift sends a selector to the
  wrong key, so the Time Slider steps nothing.

`tests/cesium-zarr-imagery.test.ts` constructs the real provider and imports
the real alias table, so both fail CI on a bump; run it, and check whether
upstream now forwards `colorScale` so the private write can go. zarr-cesium also
imports the `cesium` wrapper, which `apps/geolibre-desktop/vite.config.ts`
aliases to `@cesium/engine`: keep that alias if a bump adds more `cesium`
imports, or the globe loads a second engine.

### `maplibre-gl-planetary-computer` (`packages/plugins/package.json`): client, restore, and sync contract

GeoLibre drives this library through its public API only (0.5.0 and later):
`maplibre-planetary-computer.ts` hands the control a `STACClient` built from
`planetaryComputerStacClientOptions()` (`planetary-computer-stac.ts`), restores
saved layers with `addItemLayer` / `addMosaicLayer` and their `id` option, and
adds its own buttons through `customActions` (`planetary-computer-actions.ts`).
Nothing reaches into a private field anymore, but four behaviors are still
relied on without a type to enforce them:

- **Search is a `GET /search`.** The Planetary Computer API has rejected the
  CORS preflight a JSON `POST /search` needs, so a POST fails with "Failed to
  fetch" in the browser and the Tauri webview. GET is the library default; if
  that default changes, every search in the panel and the AI Assistant breaks.
- **The collection list falls back to the bundled snapshot.**
  `planetary-computer-collections.json` is used when the live `/collections`
  request cannot be read. `.github/workflows/refresh-planetary-computer-collections.yml`
  regenerates it monthly and opens a pull request; run
  `npm run gen:planetary-computer-collections` to refresh it by hand, then format
  the file (`npx oxfmt --write packages/plugins/src/plugins/planetary-computer-collections.json`,
  or let the pre-commit hook do it): the script writes it minified, and the
  committed copy is the formatted output.
- **`updateLayer` stores `visible` and `opacity` verbatim** before emitting
  `layer:update`. The store-to-control and control-to-store sync both compare
  with `===`; a library that rounded or coerced the values would make toggling
  visibility or opacity in the Layers panel loop forever.
- **`addMosaicLayer` with `mosaicId` adds the layer synchronously.** The restore
  path registers the mosaic's search itself, then adds the layer while the store
  sync is suspended. If the add became asynchronous, its `layer:add` event would
  fire unsuspended and drop the saved layers not yet restored.

`tests/upstream-contracts.test.ts` checks all four against the installed
package, and `tests/planetary-computer-stac.test.ts` runs the real client with
GeoLibre's options. Run both on a bump. The render presets live upstream too:
the Python API and the MCP server name them in docstrings
(`python/src/geolibre/mcp/server.py`, `skills/geolibre/references/mcp-tools.md`),
so update those lists when a preset is added or renamed.

### `maplibre-gl-raster` — stretch and gamma curves

`buildContinuousColormapRgba` (through `invertRasterAdjustments`,
`packages/plugins/src/plugins/raster-symbology.ts`) mirrors the render
pipeline's value adjustments **by hand**, inverted. Value-range opacity paints
its alpha into the injected 256-wide colormap texture, so it has to map a
texture column back to a data value — and the renderer samples that texture
_after_ rescale, the stretch curve and gamma. The mirror therefore applies each
curve's **inverse**, in the reverse of the renderer's order — gamma first, then
the stretch:

- gamma — renderer `pow(x, 1 / max(gamma, 0.0001))`, mirror
  `pow(t, max(gamma, 0.0001))`
- `sqrt` stretch — renderer `sqrt(x)`, mirror `t * t`
- `log` stretch — renderer `log(1 + 99x) / log(1 + 99)`, mirror
  `(100^t - 1) / 99`

The package exports the same curves as `applyAdjustments` /
`invertAdjustments` (0.15.0 and later), but importing them here would put the
whole ~0.35 MB raster chunk on the startup path, so `invertRasterAdjustments`
in `raster-symbology.ts` stays a hand-kept copy.
`tests/upstream-contracts.test.ts` compares it numerically with the exported
`invertAdjustments` for every stretch and a range of gammas, so a reordered
pipeline, a changed curve or a retuned log strength fails
`npm run test:frontend`. Run `tests/raster-symbology.test.ts` too.

### `maplibre-gl-raster`: split-view pane engine switches

`mountPaneRasterControl` (`packages/plugins/src/plugins/maplibre-raster.ts`)
uses private fields of the control's `_layerManager`. Each is an optional call,
so a rename fails silently. On a bump, check that these still exist:

- `_cogEngine.sync([])` and `_titilerEngine.sync([])` empty the layer list of the
  engine a pane leaves. Upstream's `setEngine` calls their `clear()`, which keeps
  that list, so the next style change would draw the old raster again. Drop the
  calls once `clear()` empties it.
- `_rebuild()` sets the deck.gl layers again when the pane's projection changes.

To check by hand, classify a raster in a split view, switch the map CRS to
EPSG:4326 and back, and confirm the second map shows the classes again.

### `maplibre-gl-raster`: pixel inspector click filter

`packages/plugins/src/plugins/maplibre-raster.ts` passes
`rasterInspectorClickFilter` to the control's public `setInspectorClickFilter`
(0.15.0 and later), so the pixel inspector ignores a click that a drawing map
tool (Measure, the Geo Editor) has claimed (#3237). Upstream's contract is that
the filter returns `true` to inspect a click and `false` to ignore it;
`tests/upstream-contracts.test.ts` pins the GeoLibre side against a claimed and
an unclaimed click.

### `maplibre-gl-raster` — rasters stay out of the depth buffer

The package draws deck.gl rasters with `depthWriteEnabled: false`. Each grid
gets different mesh triangles, so with depth writes on, a raster under another
one on a different grid punches stable holes in it (#3285). Nothing errors, so
`tests/upstream-contracts.test.ts` checks the published bundle for the flag. If
that test fails, confirm the new version still keeps rasters from fighting
before changing it.

### `maplibre-gl-raster` — checked by the compiler

`GeoLibreCogRenderEngine` (`packages/plugins/src/types.ts`) mirrors the
`RenderEngine` union that package exports (`maplibre-gl-raster` |
`cog-tiler-wasm` | `titiler`). It is hand-written rather than imported because
`types.ts` is the public plugin-API surface and importing there would make that
package's types a hard dependency of every external plugin. Unlike the mirrors
above this one is checked by the **compiler**:
`CogRenderEngineMirrorIsExact` in
`packages/plugins/src/plugins/maplibre-raster.ts` asserts both directions of
assignability against the real imported type, so a renamed or dropped engine
identifier fails `npm run typecheck`. Nothing extra to do on a bump beyond letting
the build run.

### `maplibre-gl-raster` — picker data copied to keep it off startup

`apps/geolibre-desktop/src/lib/raster-picker-mirror.ts` is a hand-kept copy of
the package's `COLORMAP_OPTIONS`, `NORMALIZED_DIFFERENCE_INDICES`,
`CUSTOM_NORMALIZED_DIFFERENCE`, `indexById` and `guessBandForRole`. The Style
panel's colormap and spectral index pickers need them as soon as they render,
and the package ships as one shared chunk, so importing even one constant put
the whole ~0.35 MB library on the startup path. Everything else GeoLibre takes
from the package is async and dynamic-imports it instead; keep new value
imports that way.
`tests/raster-picker-mirror.test.ts` compares every value and both helpers with
the package export, so a colormap added or renamed upstream fails
`npm run test:frontend`. Regenerate the copy from the package when it does.

### `cog-tiler-wasm` — read ceiling for overview-less rasters

`TILER_WINDOW_SAMPLES` in `packages/plugins/src/plugins/overviewless-raster.ts`
copies the tiler's unexported `MAX_WINDOW_SAMPLES` (`1 << 24`), the largest
source read it will make for one tile. A tiled GeoTIFF with no overviews that
needs more than that at its full extent draws nothing zoomed out, and the
raster plugin uses the copy to decide when to tell the user so (and offer a COG
conversion). If upstream raises or lowers the ceiling, the notice fires for the
wrong rasters; nothing errors. `tests/upstream-contracts.test.ts` checks the
installed `cog-tiler.js` for the constant. When it fails, update the copy and
re-check that a raster just over the new ceiling still stays blank zoomed out.

### `@fontsource-variable/vazirmatn` (`apps/geolibre-desktop/package.json`)

The Persian `@font-face` in `apps/geolibre-desktop/src/index.css` names the
package's arabic font file and copies its `unicode-range`, because the package
has no CSS entry point for a single subset. If the range moves and the copy does
not, the browser asks the font for characters it lacks, or skips it for ones it
has. After a bump, copy the arabic range from the package's `wght.css` again.
`tests/upstream-contracts.test.ts` compares the two and checks that the file is
still published.

### EPSG axis order (`packages/map/src/epsg-north-first.ts`)

`resolveEpsgProjection` reports `northFirst` (a northing or a latitude first)
for WMS 1.3.0 bounding boxes and GML URN positions. `geotiff-geokeys-to-proj4`
carried that as `+axis=ne` until 2026.12.12 dropped it (#4099), so the order now
comes from a generated list of north-first EPSG codes.
`scripts/gen-epsg-north-first.mjs` builds it from PROJ's database through the
pinned `terrio-crs` package. It reads each CRS's WKT, which keeps EPSG's axis
order, and takes the first axis of the CRS itself (a compound CRS's horizontal
part), by name: UPS North's northing comes first but points south. PROJJSON is
not used, because it writes some polar grids east first and has nothing for
dynamic CRSs. The script prints any code whose WKT has no axes. Regenerate the
list when you bump `terrio-crs`; `tests/epsg-north-first.test.ts` runs
`--check`, so a stale list fails there. A `+axis=ne` in the tables still counts,
if upstream restores it.

### Datum shifts (`geotiff-geokeys-to-proj4`, `cog-tiler-wasm`, `maplibre-gl-raster`)

The EPSG tables in `geotiff-geokeys-to-proj4` leave the datum shift
(`+towgs84`) out for many national grids, and epsg.io's PROJJSON (the default
resolver of the raster control's deck.gl engine) carries none either, so
without help those rasters land 50 to 300 m off. `packages/core/src/datum-shift.ts`
holds a small table of shifts and adds them wherever GeoLibre builds a
projection from an EPSG code or GeoTIFF geokeys:

- `cog-tiler-wasm` (the raster control's default engine) through its
  `setSourceCrsResolver` hook (0.5.0 and later), installed by
  `installCogTilerDatumShift` wherever GeoLibre imports the tiler and before
  the raster control loads;
- the deck.gl engine through the control's `epsgResolver` option
  (`packages/plugins/src/plugins/epsg-datum-resolver.ts`);
- `epsg-proj4.ts`, the OBIA `toPixel`, `polygonizeLabels` (which traces pixels
  on a stand-in grid and places the vertices through the same definition),
  the spectral profile, samgeo, point clouds and ArcGIS Zarr.

`withDatumShift` leaves a definition that already names a transformation, so
a `geotiff-geokeys-to-proj4` bump that adds shifts to its tables needs no
change here. On a bump of any of the three packages, run
`tests/datum-shift.test.ts`; it checks the British National Grid against a
PROJ-computed point. Every entry in the table was checked against PROJ's best
transformation for that code (within 2 m; 15 m for the NAD27 mean). Re-check
any entry you add the same way. S-JTSK (EPSG:4156, 5514) spans Czechia and
Slovakia, which have different 1 m operations, and a proj4 definition holds one
shift: it uses Czechia's EPSG:5239, which is within 3 m of Slovakia's EPSG:4836
at the Slovak points checked (Bratislava, Zilina, Kosice, Humenne; the test
asserts Kosice).

One definition is replaced whole, not only shifted: EPSG:31300 (Belge Lambert
72) uses Lambert Conic Conformal (2SP Belgium), which proj4 lacks and the tables
give as a plain LCC 2SP, about 745 m off. `REPLACED` in `datum-shift.ts` gives it
the parameters of EPSG:31370, the same grid as a plain LCC 2SP. PROJ has the same
gap (it uses the plain LCC 2SP formulas for that method), so check it against the
worked example in EPSG Guidance Note 7-2, not against PROJ, as the test does. If
a bump of `geotiff-geokeys-to-proj4` fixes the code, drop the entry.

### `tauri-plugin-persisted-scope` — private on-disk format

`PersistedScopeState` (`apps/geolibre-desktop/src-tauri/src/image_scope.rs`) mirrors the
plugin's private bincode `Scope` structure so GeoLibre can remove legacy
per-photo grants before the plugin synchronously replays them at startup. On a
`tauri-plugin-persisted-scope` bump, compare the upstream struct's field order
and types against this mirror and run the Rust scope-cleanup tests. Bincode
encodes fields positionally, so an upstream layout change is not compiler
checked. This mirror is Rust-side, so `tests/upstream-contracts.test.ts` does
not cover it.

The `bincode` dependency itself is pinned to the **1.x** line and Dependabot is
configured (`.github/dependabot.yml`) to skip its major bumps: the plugin writes
the file with bincode 1, so GeoLibre must decode and re-encode it with the same
wire format. Only move when `tauri-plugin-persisted-scope` moves. (bincode 3.0.0
is additionally a deliberately unbuildable release — its whole source is
`compile_error!("https://xkcd.com/2347/")`.)

### `@tauri-apps/plugin-http` — two upstream _behaviors_, not APIs

`createNativeSidecarFetch`
(`apps/geolibre-desktop/src/lib/sidecar-fetch.ts`) routes Windows sidecar traffic
through the plugin's native `fetch` and hardens it with two options whose effect
comes from `reqwest`'s implementation rather than from any documented contract.
The option _names_ are compiler-checked — `NativeFetchInit` is derived from
`typeof import("@tauri-apps/plugin-http").fetch`, so a renamed or dropped option
fails `npm run typecheck` — but the semantics are not, and both fail silently:

- `maxRedirections: 0` maps to `reqwest::redirect::Policy::none()`
  (`tauri-plugin-http/src/commands.rs`). Without it the native client follows
  redirects, and `reqwest` only strips `Authorization`/`Cookie` across hosts, so
  the per-launch `X-GeoLibre-Token` would be replayed to whatever a 3xx pointed
  at.
- `proxy: { all: { url, noProxy: "*" } }` is how the sidecar reaches the loopback
  directly. The plugin has no "disable proxy" switch, but any `ClientBuilder::proxy`
  call sets `auto_sys_proxy = false` (`reqwest/src/async_impl/client.rs`), and
  `NoProxy::from_string("*")` matches every host
  (`hyper-util/src/client/proxy/matcher.rs`), so the supplied proxy never
  intercepts either. This matters because reqwest's `system-proxy` feature _is_
  in the resolved graph (confirm with
  `cargo tree -e features -i reqwest`; the plugin's default
  `macos-system-configuration` feature pulls it in), and hyper-util's Windows
  reader copies the registry `ProxyOverride` list verbatim — it never expands the
  `<local>` token Windows writes for "bypass proxy server for local addresses".
  Drop this and a corporate-proxied Windows machine sends the sidecar request
  body and token to the proxy.

`tests/sidecar-fetch.test.ts` pins the options the adapter passes, which catches a
careless edit here but cannot exercise the Rust side. On a plugin bump, re-check
both behaviors against the sources above; the failure modes are a leaked token and
a sidecar that is unreachable only for proxied users, neither of which shows up in
CI or on an unproxied dev machine.

### `cesium` / `@cesium/engine` / `@cesium/widgets` — runtime assets fetched by URL

The 3D globe pane loads its code from **`@cesium/engine`** but its runtime
assets from the **`cesium`** wrapper. Both are dependencies and both must move
together: `cesium@1.x` pins the matching `@cesium/engine`, and the prebuilt
Workers/Assets staged from the wrapper have to match the engine running them.
**`@cesium/widgets`** is a third dependency on the same clock — it depends on
`@cesium/engine` itself — and it supplies the globe's home, scene-mode and
fullscreen buttons (`packages/map/src/cesium-widget-controls.ts`).

The code imports the engine and the widgets directly rather than through the
`cesium` barrel, which re-exports both and defeats tree-shaking — the base-layer
picker, geocoder, info box and Knockout all shipped in the lazy chunk even when
the pane built a bare `CesiumWidget`. Reverting to `import("cesium")` adds
~340 KB back with no build error and no test failure.

After a bump, check all five — none of these fail the build:

- **Asset copy.** `vite-plugins/copy-cesium-assets.ts` copies `Assets`,
  `ThirdParty`, `Widgets` and `Workers` out of `cesium/Build/Cesium` into
  `public/cesium/`, keyed on the installed version. The copy is gitignored, so a
  stale one is refreshed automatically. A directory _renamed or removed_
  upstream fails loudly — `cpSync` throws `ENOENT` from `buildStart`, so the dev
  server and the build both stop. The silent case is the opposite one: a runtime
  directory _added_ upstream is simply not in `RUNTIME_DIRS`, so it is never
  copied and only surfaces as a 404 when the globe reaches for it.
- **`CESIUM_BASE_URL`.** `CesiumCanvas.tsx` derives it from the app's
  `BASE_URL`, not a hardcoded `/cesium`, so a sub-path deploy (the `/demo/`
  build) still resolves. Cesium reads it at import time; if the Workers 404 the
  render loop dies with no error boundary.
- **The stylesheets.** `CesiumCanvas.tsx` links four paths by hand
  (`CESIUM_CSS_PATHS`) rather than the 32 KB `Widgets/widgets.css`:
  `Widgets/CesiumWidget/CesiumWidget.css` for the canvas sizing, credit
  container and error panel; `Widgets/shared.css` for the `.cesium-button`
  chrome both toolbar widgets are built from; and
  `Widgets/SceneModePicker/SceneModePicker.css` plus
  `Widgets/FullscreenButton/FullscreenButton.css` for those two widgets. Check
  every one after a bump — a `<link>` to a path upstream moved 404s silently, and
  the failure is cosmetic in a way no assertion catches: the globe still mounts,
  but its canvas stops filling the pane, or a toolbar button loses its size and
  renders 0x0. (The home button has no stylesheet of its own; `shared.css` is
  all it needs.)
- **The widget classes and view models.** `cesium-widget-controls.ts` builds
  `HomeButton`, `SceneModePicker` and `FullscreenButton` directly and writes
  their tooltips through `viewModel.tooltip` / `tooltip2D` / `tooltip3D` /
  `tooltipColumbusView`. `index.css` then restyles them through Cesium's own
  class names (`.cesium-button`, `.cesium-toolbar-button`,
  `.cesium-sceneModePicker-wrapper`). A renamed observable leaves the English
  default in place; a renamed class leaves Cesium's dark-blue chrome on a
  GeoLibre toolbar. Neither fails the build. Tooltip assertions live in
  `e2e/cesium-primary-renderer.spec.ts`, alongside control mounting and alignment
  checks. The fullscreen button is the fragile
  one: its tooltip is a read-only computed, so the translated string is written
  onto the element from a `fullscreenchange` listener and survives only because
  DOM listeners fire in registration order. If a bump makes the widget update
  its own title differently — batched on a microtask, or bound to another
  target — the label reverts to English _after the first toggle_, which is why
  the spec toggles fullscreen and re-reads the title rather than checking it
  once at mount.

  **Scene-mode lifetime:** the 2D/3D/Columbus picker controls the current
  `CesiumWidget` only. Recreating the widget, including switching to MapLibre
  and back or reopening a project, starts in 3D. The project retains its
  rendering engine and camera, but does not serialize the Cesium scene mode.
  Scene-mode persistence is outside the toolbar integration's scope; adding it
  requires an explicit project/store field and restoration for each Cesium pane.

- **PWA globs.** `**/cesium-*` / `**/Cesium-*` in `vite.config.ts` keep the
  chunk out of the app-shell precache and CacheFirst-cache it instead. A chunk
  renamed out of that pattern would be precached, adding megabytes to first load.

`e2e/cesium-globe.spec.ts` mounts the real engine keyless and drags the globe,
so it catches a broken `CESIUM_BASE_URL` or a dead chunk.
`e2e/cesium-primary-renderer.spec.ts` adds the toolbar: it asserts the three
buttons mount, carry translated tooltips, and share a right edge, which catches a
renamed view-model observable and the 0x0-button case of a missing stylesheet.
`tests/upstream-contracts.test.ts` adds the static half: `Build/Cesium`'s
directories must equal `RUNTIME_DIRS`, every `CESIUM_CSS_PATHS` file must exist
and define each `.cesium-*` class `index.css` restyles, and the view models
must still carry the tooltip observables. None of these catches the bundle-size
regression — check that in the build output.

### ArcGIS Maps SDK for JavaScript — loaded from Esri's CDN

The ArcGIS renderer (`docs/arcgis-renderer.md`) has **no npm dependency**.
`packages/map/src/arcgis-sdk.ts` imports the SDK's ES modules from
`https://js.arcgis.com/<ARCGIS_SDK_VERSION>/@arcgis/core/…` at runtime and
types the surface it uses by hand, so nothing here is checked by the compiler
against Esri's declarations. Bumping `ARCGIS_SDK_VERSION` is therefore a
manual check, not a Dependabot event:

- **Module paths and default exports.** `SDK_MODULES` in `arcgis-sdk.ts` lists
  every module the engine loads. `tests/arcgis-renderer.test.ts` only checks the
  assembly against fakes; probe the real CDN (`curl -sI` each URL returns 200)
  and mount a pane in a browser — a moved module rejects the whole load and the
  pane shows the error banner. Also check the deck adapter's lazy imports in
  `packages/plugins/src/plugins/arcgis-deck/overlay.ts`:
  `layers/Layer`, `views/2d/layers/BaseLayerViewGL2D`, and
  `views/3d/webgl/RenderNode`. Mount a deck.gl layer in both a 2D MapView and a
  local SceneView after a version bump; those imports are outside the engine's
  module registry.
- **The legacy widgets.** `widgets/Zoom`, `Compass`, `ScaleBar`, `Fullscreen`
  and `Locate` back the built-in controls. Esri deprecated them in 4.32 in
  favour of web components and still ships them in 5.x with a console warning
  each; a release that drops them breaks `setBuiltInControlVisible`. The
  replacement is the `@arcgis/map-components` CDN build. Attribution already
  uses the 5.x path: the view draws it while `view.attributionVisible` is on,
  so the deprecated `Attribution` widget is not loaded.
- **The Compass widget's `viewModel.reset`.** The engine overwrites it so a
  click levels the pitch as well as the heading, as MapLibre's compass does.
  That member is not part of the typed surface, and a missing `viewModel` is
  skipped quietly, so a release that restructures it silently reverts the
  compass to heading-only. After a bump, tilt a scene and click the compass:
  both heading and tilt must return to 0.
- **The ESM CDN notice.** The SDK logs "Only use ES modules from ArcGIS CDN for
  testing" on load; Esri's documented production path is an npm build, which
  this renderer deliberately avoids (see the size argument in issue #2421). The
  AMD CDN (`<script src="https://js.arcgis.com/<version>/">`) is the supported
  alternative if the ESM CDN is ever withdrawn.
- **Hit-test attributes.** `GeoJSONLayer` graphics only carry the fields the
  renderer reads unless `outFields: ["*"]` is set; identify depends on the
  compiler's `gl__id` field arriving. `e2e/arcgis-renderer.spec.ts` (opt-in,
  `ARCGIS_API_KEY`) is the check.
- **CSP and caching.** `https://js.arcgis.com/` is allow-listed in `script-src`
  and `font-src` in `tauri.conf.json` and `docker/nginx.conf`, and cached by
  the `geolibre-arcgis-sdk` service-worker rule in `vite.config.ts`. The
  version is in every URL, so a bump mints new cache entries.

### JAXA Earth API for JavaScript — loaded from JAXA's server

The JAXA Earth plugin draws its tiles with JAXA's "JAXA Earth API for
JavaScript", which is not published to npm.
`packages/plugins/src/plugins/jaxa-earth-api.ts` fetches the release named by
`JAXA_EARTH_API_VERSION` from `data.earth.jaxa.jp`, refuses it unless its
SHA-256 equals `JAXA_EARTH_MODULE_SHA256`, and imports it from a `blob:` URL.
The module has no imports of its own, so no CSP change is needed (`blob:` is in
`script-src` and the fetch runs under `connect-src`). The surface it uses
(`ImageCollection`, `TileGenerator`, `image.ColorMap`, `Resampling`) is typed
by hand, so the compiler does not check it against JAXA's `jaxa.earth.esm.d.ts`.

The checksum is the only trust boundary: once imported, the module runs with
the app's full privileges, including the Tauri IPC bridge on desktop. To move to
a new release, bump the version, compute the checksum from the exact bytes JAXA
serves (`curl -s <module url> | sha256sum`), review the module and the
new `.d.ts` diff against the members above before committing the hash, and add a
dataset from the panel in a browser. If JAXA republishes the
pinned file in place, every JAXA layer fails with a "module changed" error
until the checksum is updated.

### Desktop CSP `script-src` allowlist

The desktop CSP (`apps/geolibre-desktop/src-tauri/tauri.conf.json`) does not
allow all of `https://cdn.jsdelivr.net/npm/`. It lists one version-pinned path
per package the app executes from jsDelivr. That blocks scripts from any other
package or version on the CDN; it does not verify what is served at an allowed
path, so a compromised release at a pinned path still runs, and CSP stops
checking paths once a request is redirected. Each version is owned by
something else, so a bump can move the URL the app requests while the CSP keeps
the old one. The packaged app then hits a CSP block that `tauri dev` never
shows, because `tauri dev` does not apply the CSP. `tests/tauri-csp.test.ts`
re-derives every path from its owner and fails when they disagree:

| `script-src` path | Owner (bump this, then update the CSP) | Loaded by |
| --- | --- | --- |
| `pyodide/v<ver>/full/` | `PYODIDE_VERSION` in `pyodide-config.ts` | Pyodide's `import()` of `pyodide.asm.js` (Python Console) |
| `npm/@electric-sql/pglite@<ver>/`, `npm/@electric-sql/pglite-postgis@<ver>/` | lockfile | `pglite-loader.cdn.ts` (SQL Workspace → PostGIS) |
| `npm/onnxruntime-web@<ver>/dist/` | `ORT_VERSION` in `packages/processing/src/ort.ts` | onnxruntime's `import()` of its wasm glue (object detection, SAM) |
| `npm/@duckdb/duckdb-wasm@<ver>/dist/` | lockfile (`apps/geolibre-desktop`) | `maplibre-gl-components`' DuckDB converter: a blob worker that calls `importScripts()` on the worker URL from `getJsDelivrBundles()` |
| `npm/@duckdb/duckdb-wasm@1.31.0/`, `npm/sql.js@1.13.0/dist/`, `npm/geojson-vt@4.0.2/`, `npm/vt-pbf@3.1.3/` | URLs hard-coded in `maplibre-gl-vector` | Add Data → Vector Layer (DuckDB, the GeoPackage patch, the MVT fallback) |
| `npm/apache-arrow@…`, `npm/tslib@…`, `npm/flatbuffers@…`, `npm/pbf@…`, `npm/ieee754@…`, `npm/@mapbox/point-geometry@…`, `npm/@mapbox/vector-tile@…` | jsDelivr's `/+esm` builds of the `maplibre-gl-vector` URLs above | the `import` statements inside those bundles |

Blob workers inherit the page's CSP, so `importScripts()` in one is checked
against `script-src`. Workers started from the app's own files
(`pyodide-worker.js`, the DuckDB and Whitebox workers) carry no CSP at all:
Tauri only attaches the policy header to HTML responses. Wasm, wheels, PGlite
data and the CereusDB/gdal3.js binaries are `fetch`ed, so `connect-src`
covers them.

When `maplibre-gl-vector` changes a CDN URL, the test's
`MAPLIBRE_GL_VECTOR_URLS` assertion fails. Re-derive the transitive `/+esm`
paths by listing each new bundle's imports, for example
`curl -s https://cdn.jsdelivr.net/npm/vt-pbf@3.1.3/+esm | grep -o '/npm/[^"]*'`,
recursing into each result, then update `ESM_TRANSITIVE_PATHS` and the CSP
together.

The web build's CSP (the app `location /` in `docker/nginx.conf`) lists exactly
the same pinned paths, and the test fails when the two lists disagree, so update
both files in the same change. There too the app's own worker files carry no
CSP: nginx serves `.js` files from the static-asset location, which sends none.
The JupyterLite location allows only `pyodide/` from jsDelivr, unpinned: the
site's Pyodide comes from whichever `jupyterlite-pyodide-kernel` release pip
resolves when the image is built.

A self-hosted `VITE_PYODIDE_INDEX_URL` mirror needs no CSP change in either
build: `pyodide-console.ts` fetches the mirror's entry scripts and runs them
from `blob:` URLs, and the vector-tools worker is not under the CSP. A rebuilt
app that loads scripts from any other host needs that host's path added to
`script-src` in both files.

**`'unsafe-eval'` stays.** `maplibre-gl-vector` builds its CDN loader with
`new Function("url", "return import(url)")` at module scope, and that module is
in the startup graph. Without `'unsafe-eval'` the packaged app throws an
`EvalError` while booting and shows a blank window (verified on the Linux
WebKitGTK build). Other features compile strings at runtime as well: the
attribute field calculator (`attribute-expression.ts`), the raster calculator
(`raster-client.ts`), the AI Assistant's JavaScript tool, the Earth Engine code
editor, Emscripten embind glue (`maplibre-gl-lidar`, `maplibre-gl-splat`), and
`ndarray`, Ajv and Mapillary's filter compiler. `'wasm-unsafe-eval'` alone is
not enough for any of these. Dropping `'unsafe-eval'` starts with an upstream
`maplibre-gl-vector` change, and then each of these consumers needs a
replacement.

**`connect-src` keeps `https:` and `http:`.** Users add tile, COG, vector and
service URLs from arbitrary hosts (XYZ, WMS/WMTS, ArcGIS, STAC, PMTiles), and
some of those hosts are plain-HTTP servers on a LAN, so no fixed host list can
cover them. `img-src` keeps `https:` for the same reason.

**`style-src` is exempt from Tauri's asset CSP rewrite.** At build time Tauri
hashes every inline `<style>` in `index.html` into `style-src` and adds a
nonce. A hash or nonce makes the browser ignore `'unsafe-inline'`, so the
`<style>` elements that external plugins and several libraries inject at
runtime are blocked, and only in the packaged app (#3210, after the startup
placeholder style landed in `index.html`). `"dangerousDisableAssetCspModification":
["style-src"]` keeps the policy as written. That deliberately lets
`'unsafe-inline'` cover every inline style again, which is how 3.4.0 and earlier
behaved; `script-src` still gets Tauri's nonces and hashes.
`tests/tauri-csp.test.ts` fails if the exemption is dropped or widened.

### `yjs` (`packages/collab-core/package.json`) — private document internals

The collaboration relay core (`packages/collab-core/src/crdt-relay.ts`) and
document model (`crdt.ts`) read a few Yjs internals that are not public API,
checked against yjs 13.6.33:

- `doc.store.pendingStructs` / `doc.store.pendingDs`: `RelayDoc.receive`
  drops updates whose dependencies never arrived. Covered by "drops updates
  whose dependencies never arrived" in `tests/collab-crdt-relay.test.ts`.
- `type._item.parent` / `_item.parentSub`: `touchedLayers` finds which layer a
  change landed under for the layer-lock check. Covered by the lock tests in
  `tests/collab-crdt-relay.test.ts` and `workers/collab-node/test/crdt.test.ts`.
- `doc._transaction`: `ProjectDoc.write` detects a caller's open transaction.
  Covered by "writes correctly inside a caller's transaction" in
  `tests/collab-crdt.test.ts`.
- lib0 decodes an object key `__proto__` by assignment; `safeJson` in
  `crdt.ts` rebuilds such values. Covered by the `__proto__` tests there.

After a Yjs bump, run those suites (`npm run test:frontend` and
`npm test -w geolibre-collab-node`).

### `httpx` (`backend/geolibre_server_api/pyproject.toml`) — private transport pool

The projects server's protection against identity-provider requests to internal
addresses (`geolibre_server_api/egress.py`) needs an httpcore network backend,
which `httpx.HTTPTransport` does not accept. `GuardedTransport` therefore
replaces the private `HTTPTransport._pool` with an `httpcore.ConnectionPool`
built on `GuardedBackend`. If `_pool` is renamed, building the transport raises
`RuntimeError` at startup. If httpx keeps `_pool` but stops sending requests
through it, the guard is bypassed with no error. After a bump, check that
`HTTPTransport.handle_request` still sends requests through `self._pool`, and
run `python -m pytest backend/geolibre_server_api/tests/test_egress.py`
(`test_identity_provider_client_refuses_loopback` makes a real connection
through the transport).

### Managed `uv` pin (sidecar runtimes and desktop sidecar bootstrap)

When uv is neither configured (`GEOLIBRE_UV`) nor on `PATH`, both the sidecar
(`backend/geolibre_server/geolibre_server/app/runtime.py`) and the desktop app
(`apps/geolibre-desktop/src-tauri/src/uv_bootstrap.rs`) download a pinned uv
release archive and verify its SHA-256 before extracting it. `UV_VERSION` and
`UV_RELEASE_SHA256` in `runtime.py` are the source of truth; the Rust constants
mirror them and `backend/geolibre_server/tests/test_runtime_uv_bootstrap.py`
fails when they differ. To bump uv, take each digest from the release's official
`<archive>.sha256` asset
(`https://github.com/astral-sh/uv/releases/download/<version>/<archive>.sha256`),
never from a local download, and update both files in the same PR.

For a sidecar archive mirror, set `GEOLIBRE_UV_DOWNLOAD_BASE_URL` with the layout
`<base>/<version>/<archive>`. The former `GEOLIBRE_UV_INSTALL_BASE_URL` setting
is ignored with a warning because remote installer scripts are no longer used.

### CRS registry (`apps/geolibre-desktop/src/data/crs-registry.json`)

The coordinate system explorer (#3932) will read a generated catalog of the active
geographic 2D and projected systems of EPSG and ESRI (names, projection
methods, areas of use, bounding boxes). Nothing in it is written by hand:
`scripts/gen-crs-registry.mjs` builds it from Terrio's CRS catalog, which Terrio
itself derives from PROJ's database. The script reads the `crs.json` that the
`terrio-crs` npm package ships, which is the only source: the package is a root
`devDependency` pinned to an exact version, so a regeneration is reproducible,
and the document records that version. `--source <file>` reads another
`crs.json`.

- **Refresh it** by bumping `terrio-crs` in the root `package.json`, running
  `npm install`, `node scripts/gen-crs-registry.mjs` and
  `node scripts/gen-epsg-north-first.mjs`, then committing the
  JSON. `--check` exits 1 when the committed JSON differs from a fresh build.
- **What it keeps:** active (not deprecated) geographic 2D and projected
  systems of EPSG and ESRI. A system the package does not list is not in the
  explorer (for example ESRI:54099, Spilhaus, is absent from `terrio-crs`
  0.3.3).
- **`tests/crs-registry.test.ts`** pins a few well-known systems and the
  invariants the explorer relies on (unique ids, sane boxes, a method for every
  projected EPSG system), so a refresh that breaks one fails there.
- **Keep the attribution** in [Acknowledgements](acknowledgements.md): EPSG data
  is redistributed under IOGP's terms with that notice.
  Every build also writes the notices to `licenses/crs-registry/` (the
  `thirdPartyLicensePlugin` in `vite.config.ts` copies `NOTICE` and
  `LICENSE-THIRD-PARTY.md` from the installed `terrio-crs`), so the attribution
  travels with the data.
- **Keep the data out of the service worker precache, and the code in it.** The JSON
  (about 690 KB) is the `crs-registry-data` chunk (`manualChunks` in `vite-chunking.ts`),
  and `vite.config.ts` ignores `**/crs-registry-data-*.js`. The small `crs-registry-<hash>`
  module holds the code `CrsField` imports statically, so it must stay precached. After
  changing chunking, build and check that `dist/sw.js` lists the second and not the first.
- **It is loaded on demand** (`loadCrsRegistry` in `lib/crs-registry.ts`), the
  first time the explorer opens or a table list needs system names (`useCrsRegistry`),
  and stays out of the startup bundle. Do not
  import it statically.

## Shared dependency ranges

`apps/geolibre-desktop` and `packages/plugins` declare many of the same
upstream packages. If a bump moves the range in only one of them, npm can no
longer hoist one copy and nests a second under the workspace that disagrees:
the app bundles two versions, and the contract tests above check one copy while
the other runs. Dependabot opens one PR per manifest, so this is easy to merge
by accident. `npm run check:shared-deps` (`scripts/check-shared-deps.mjs`, run
in the CI "Lint and type check" job) fails when a package declared in both
manifests, in any dependency section, carries different ranges. Fix it by
giving both the same range and refreshing `package-lock.json` in the same PR.

### One shared `three`

The app and its three-based plugins (`maplibre-gl-3d-tiles`, `maplibre-gl-splat`,
`maplibre-gl-components`, deck.gl mesh layers) share one copy of three. Two things
keep it that way:

- The upstream opengeos packages keep three out of their ES `dist` and declare it as
  a peer (`maplibre-gl-splat` >= 0.2.9, `maplibre-gl-3d-tiles` >= 0.5.11,
  `maplibre-gl-components` >= 0.31.2). An older release inlines its own three again.
- The root `package.json` `overrides` pins `three` to the app's range, because
  `@dvt3d/maplibre-three-plugin` declares `three: ^0.178.0` (0.178.x only) and would
  otherwise pull in a second, older copy. `mapillary-js` also declares an old three,
  but its `dist` bundles its own copy and never imports it, so the override is
  harmless there. Opening the Mapillary viewer still loads that bundled 0.134 copy,
  the only remaining "Multiple instances of Three.js" warning.

When bumping `three`, move the override with the app's range, then run
`npm ls three`: it should list one version. If npm keeps a stale nested copy,
follow the lockfile clean-up in
[Dependency updates and the audit allowlist](#dependency-updates-and-the-audit-allowlist).
Spark's `dist` embeds three inside its sort worker's source string. That copy runs in
a Web Worker and never registers as a second main-thread instance.

### One `a5-js`, on the A5 v1 index

A5 v1 (`a5-js` 1.0) renumbered every cell: the cells are the same, but their
IDs are not compatible with v0 (`a5-js` <= 0.10). GeoLibre speaks v1 everywhere
(the A5 grid plugin and the DGGS tools in `@geolibre/processing`). Two
dependencies still lag:

- `@deck.gl/geo-layers` 9.4 declares `a5-js: ^0.10.0` for `A5Layer`, which
  plugins reach through the plugin API. The root `package.json` `overrides`
  forces it onto the app's `a5-js` (A5Layer only calls `cellToBoundary` and
  `hexToU64`, unchanged in v1). Drop the override once a deck.gl release depends
  on `a5-js` 1.x, and check `npm ls a5-js` lists one version.
- The DuckDB `a5` community extension built for the bundled DuckDB-WASM (DuckDB
  v1.5.1) is still on the v0 index; only DuckDB >= 1.5.6 gets the v1 build.
  `packages/processing/src/a5-tools.ts` passes every ID the extension returns
  through `migrate()`, and DGGS Compact runs A5 client-side on `a5-js`. When a
  `@duckdb/duckdb-wasm` bump moves to DuckDB >= 1.5.6, remove the migration
  (DGGS Generator/Binning would otherwise migrate v1 IDs a second time).

## Adding a blend mode

**Do not add a blend mode without checking it in the browser.** MapLibre's blend
state covers the alpha channel too, and it composites a blended layer as one
viewport-filling quad, so any mode that does not reduce to "leave the destination
alone" at zero source alpha repaints the whole map. That is what disqualified
`darken` (a `MIN` equation erased the entire basemap to transparent black) and
`subtract` (a reverse subtract left the canvas at `dstA - srcA`, showing the page
through the layer). The shipped list is `BLEND_MODES` in `@geolibre/core`, and
both the unit test's blend simulator and the e2e spec pin their exclusion.

Only `fill` and `line` have a `*-layer-opacity` in the style spec, so only they
blend as a **whole layer**; `circle` and `fill-extrusion` blend per symbol and
visibly double-darken where symbols overlap on screen (measured under Multiply:
`rgb(23, 77, 220)` in the overlap vs `rgb(76, 136, 222)` on a single symbol). That
is upstream's limitation, documented in
[Managing Layers](user-guide/layers.md); the test "has a layer-level composite for
fill and line only" fails if a bump adds one of the missing properties, at which
point extend `COMPOSITE_LAYER_TYPES` and `style-mapper` together and drop the
caveat.

The Style-panel control (`blendModeControl` in `StylePanel.tsx`, rendered in each
of its terminal branches) is gated on `!pluginOwnsPaint && !controlRendersLayer`:
blending only reaches layers **GeoLibre itself paints**, so anything a control
renders or paints (3D Tiles, Gaussian splats, LiDAR, the COG raster control, and
Add Vector Layer, which sets `customLayerType` _and_ `controlOwnsPaint`) is
excluded — layer-sync never applies `fillPaint`/`linePaint` to those, so the
`*-layer-opacity` that elects the composite never lands and a Blend menu there
would silently do nothing. Keep `docs/user-guide/layers.md` and
`tests/layer-blend-modes.test.ts` ("the layer kinds the Blend control is offered
for") in step with that gate; build the test's mocks the way the real controls
build their metadata, or they pass on shapes that never occur.

## CDN cache browser tests

`e2e/pyodide-cache.spec.ts` runs against the production service worker and
requires HTTPS access to `cdn.jsdelivr.net`. It loads the pinned Pyodide
runtime script and its npm CDN copy used to create a real opaque response.
Run it with `npm exec playwright -- test e2e/pyodide-cache.spec.ts --project=features`.
The dev server has no service worker, and offline-only runners cannot execute
this network-bound regression. Keep real browser CORS and Cache Storage
semantics in the test rather than replacing responses with route mocks.

## Coverage floors

The `:coverage` test variants run the same suites and print a coverage summary;
CI runs them so every build reports coverage. They are **gated on a floor**:
`test:frontend:coverage` fails below 78% lines / 78% branches / 63% functions.
The three Python suites are gated with pytest-cov:

| Suite | Command | Floor | Where the floor lives | CI |
| --- | --- | --- | --- | --- |
| Sidecar (`backend/geolibre_server`) | `npm run test:backend:coverage` | 76% | `--cov-fail-under` in the root `package.json` | `ci.yml` "Backend tests" (`ci:backend`) |
| Projects and identity server (`backend/geolibre_server_api`) | `npm run test:server-api:coverage` | 87% | `--cov-fail-under` in the root `package.json` | `ci.yml` "Backend tests" (`ci:backend`) |
| Python package (`python/`) | `npm run test:python:coverage` | 88% | `fail_under` in `python/pyproject.toml` | `publish-python.yml` "Test Python package" |

The Python package's floor sits in its own `pyproject.toml` rather than in
`package.json` because `publish-python.yml` only runs for changes under
`python/` (and the app sources it bundles), so a floor kept in `package.json`
could change without that workflow running.

The floors sit a few points under the current numbers as a **ratchet**:
regressions fail CI, and when coverage rises comfortably above a floor, raise
the floor to lock in the gain. Measure in the environment CI installs (the
backend `test` extras, or the package list in `publish-python.yml`), since a
suite whose optional dependencies are missing skips tests and reports less.

Most of the sidecar's raster, conversion, OBIA and point cloud workers run as
subprocesses in production, where coverage cannot see them. Their tests call
each worker's `main()` in-process instead (`_run_worker` in
`tests/test_workers_and_job_manager.py`, and `test_raster_workers_in_process.py`
/ `test_workers_in_process.py`), which is what lets the floor count them; test a
new worker the same way.

The frontend report only counts files a test actually imports, so a module with no
test does not appear at all rather than as 0%. That is the part that bites:
writing the _first_ test for a large untested module reads as a coverage
**regression**, because the module and everything it imports enter the denominator
at once. GeoLibre#1784 added a test that imported `usePlugins.ts` and so pulled in
the whole built-in plugin registry, 39 files, dropping function coverage 72.90% →
60.36% and reddening `main`. The fix is to test against a leaf module rather than
to lower the floor (GeoLibre#1888 extracted `lib/plugin-layer-queries.ts`;
`geo-editor-geometry.ts` in `@geolibre/plugins` is the same pattern). Check what a
new test _transitively_ imports before assuming a coverage drop means the code got
worse. The [untested module ratchet](#untested-module-ratchet) below
keeps the large modules that no test loads from staying out of sight.

`test:frontend:coverage` runs through `scripts/coverage-check.mjs` rather than
calling `node --test` directly. Node still writes the report and enforces all
three floors, but `scripts/coverage-merge.mjs` first merges the coverage of the
test processes (one per test file) into one result per source file. Node can
merge it too, but its line coverage then depends on the order it reads the
processes' results in. Some source files are compiled in two ways, such as those
a component test loads through `tests/helpers/vite-hooks.ts`. Node cannot match
up the two versions, and the lines of the one it reads later replace the other's,
whichever tests ran them. That is how two runs over byte-identical sources once
reported 81.82% and 76.47% of lines, with no difference in branches or functions
(GeoLibre#1889). The script keeps one version of each file, the one in which the
most functions were called, whatever order it reads them in, so a shortfall is
not retried. Lines that only the other version ran count as missed: about 850 of
them, or 0.1 points, when this was written.

Merging is also what lets CI split the tests. Each "Frontend tests" job runs
`npm run test:frontend:coverage -- --shard=1/3` (and so on), which saves the
merged coverage of its share of the test files, and the "Frontend coverage" job
runs it with `--merge` to report on all of them together. Without either flag, it
does the whole suite in one go.

The backend coverage runs (and `npm run ci`, which calls the `:coverage` variants)
need `pytest-cov`, from the sidecar's `dev` extra and the identity server's
`test` extra. Install the **`test`** extra to
run the _full_ backend suite — without the optional engines
(geopandas/rasterio/sedona/httpx) the vector/raster/SQL/ML tests skip themselves
and CI is green but hollow: `pip install -e "backend/geolibre_server[test]"`.

### Untested module ratchet

Because the report only counts imported files, a large module that no test
loads is invisible to the floors. `npm run check:untested-modules`
(`scripts/check-untested-modules.mjs`) makes those visible. It reads the lcov
report `test:frontend:coverage` writes to `coverage/frontend.lcov`, which lists
every file the suite loaded directly or transitively, and compares it with every
source file under `apps/*/src` and `packages/*/src`. Declaration files, `index.*`
barrels, locale catalogs, and generated files (an `AUTO-GENERATED`,
`@generated`, or `DO NOT EDIT` header, plus the Whitebox menu catalog) do not
count. It runs right after the coverage step in `ci:frontend`, so in CI's
"Frontend coverage" job and in `npm run ci`; `ci:web` skips it because it does
not measure coverage. Run it locally after `npm run test:frontend:coverage`.

Every untested source file over 500 lines must be listed in
`scripts/untested-modules-baseline.json` with its line count, and the check
fails when:

- **A new file over 500 lines appears that no test loads.** Add a test that
  imports it, or a leaf module extracted from it (see above for why testing the
  leaf keeps the coverage floors steady). A renamed baseline file shows up as
  new: move its entry to the new path.
- **A baseline file grows more than 50 lines past its recorded count** with
  still no test loading it. Add a test, or put the new code in a tested module.

The baseline only shrinks. When an entry gains a test, drops to 500 lines or
fewer, or is deleted, the check prints a hint;
`npm run check:untested-modules -- --prune` removes those entries and lowers the
counts of entries that shrank, and never adds one. Do that in the same PR so the
gain is kept. `--write-baseline` rewrites the file from scratch and exists only
to bootstrap it; do not use it to absorb a new untested module.

The same command also prints, without gating, the backend sidecar modules that
have no `test_<module>.py` or `test_<module>_*.py` in
`backend/geolibre_server/tests`. Some are exercised through other test files
(the route tests drive `app/main.py`), so treat the list as a prompt to check,
not a count of untested code.

## Lint warning ratchet

`npm run lint` runs two sequential passes, each with its own warning ratchet
in the root `package.json`: both `lint:syntax` (ESLint) and `lint:typed`
(floating-promise checks) are held at 0 warnings, so any new warning fails lint.
The budgets are kept apart; fixing one kind cannot make room for a new
warning of the other kind.
The warnings come from `react-hooks/exhaustive-deps`,
`@typescript-eslint/no-explicit-any`, the type-aware
`typescript/no-floating-promises` (desktop app, package and worker `src/`
only, checked against each file's nearest `tsconfig.json`), and
`local/no-physical-tailwind` (`eslint-rules/no-physical-tailwind.mjs`, the
right-to-left rule from [Internationalization](i18n.md#right-to-left-languages)),
and two `eslint-plugin-jsx-a11y` rules (`control-has-associated-label`,
`no-static-element-interactions`) on app and package `.tsx`.

ESLint retains the syntax, accessibility, React, and local architecture rules.
The semantic pass uses pinned Oxlint and `oxlint-tsgolint` versions through
`scripts/lint-typed.mjs` and `.oxlintrc.json`. It does not load every workspace's
TypeScript program into ESLint's process. Native compiler/configuration errors
fail the command. Source roots deliberately exclude vendored Tauri projects;
the MCP App is outside the existing typed-rule scope, while CI type-checks it
with `npx tsc -p apps/geolibre-mcp-app --noEmit` in the lint job and builds it
with `npm run build:mcp-app` in the "Build and worker tests" job.

A local comparison on 2026-11-24 used the original ESLint configuration and
the new complete command sequentially on the same source snapshot (Linux,
16 available CPUs, Node 26.10.0, one run each):

| Lint command | Wall time | Largest child peak RSS |
| --- | ---: | ---: |
| Original type-aware ESLint | 95.79 s | 9.58 GiB |
| Syntax ESLint + typed Oxlint | 52.28 s | 2.12 GiB |

All 114 diagnostic locations and rules matched. The baseline used a 16 GiB
Node heap limit; the new command used the default heap. RSS was measured with
`resource.getrusage`/`wait4` and describes the largest child process, not
aggregate process-tree memory. These are single local measurements, not CI
performance guarantees. Pinned native backend upgrades still need semantic
fixtures and comparison against the existing diagnostics.

`eslint-plugin-jsx-a11y` 6.10 declares ESLint up to 9 as a peer. It runs under
ESLint 10, and the `overrides` entry for it in the root `package.json` points its
peer at the installed ESLint. When the plugin publishes ESLint 10 support, drop
that override. If a future ESLint breaks the plugin, `npm run lint` fails
loudly; pin ESLint or disable the two rules rather than reaching for
`--legacy-peer-deps`.

- **A PR adds a warning:** fix it. For a floating promise that is a deliberate
  fire-and-forget, prefix the call with `void` and make sure it handles its own
  rejection. For a class that must stay physical (a map-anchored overlay, say),
  add `// eslint-disable-next-line local/no-physical-tailwind -- <why>`. Do
  not raise the limit.
- **A PR fixes warnings:** lower the corresponding syntax or typed limit to
  its new count in the same PR, so the gain is kept.
- **A disable directive goes stale:** ESLint reports an `eslint-disable`
  comment that no longer suppresses anything as an **error**
  (`reportUnusedDisableDirectives`), so the ratchet cannot be dodged by a
  leftover directive hiding a future warning on that line. Delete it
  (`eslint --fix` removes it, but leaves a blank line and any `--` reason that
  wrapped onto the next line, so tidy those up). In JSX children a directive
  has to be a `{/* eslint-disable-next-line ... */}` expression comment.
  Typed exceptions use `// oxlint-disable-next-line typescript/no-floating-promises -- <why>`.
  The typed runner reports stale Oxlint directives as errors even below its
  warning budget. It leaves unused `eslint-disable` diagnostics to ESLint,
  because the typed pass does not run the rules those comments suppress.
  Do not use an ESLint directive for the migrated promise rule: ESLint's
  unused-directive check rejects it.
- **A PR turns on a new rule:** the one time the limit goes up. Raise it by
  exactly the new rule's count on the code as it is, say so in the PR, and fix
  those warnings over time like the rest.

## Test type-check ratchet

The frontend tests run under `node --import tsx --test`, and tsx strips types
without checking them, so a test fake that drifts from the interface it stands
in for (a renamed property, a new required member, a changed argument) still
runs and still passes. `npm run typecheck:tests` closes that gap: it runs
`tsc --noEmit` over three projects in `tests/` and fails when the number of
errors in test files rises above `--max-errors` (in the root `package.json`).
It runs in CI's "Lint and type check" job and in `npm run ci` / `ci:web`.

- `tests/tsconfig.json` checks every test against the DOM lib with the Node,
  React and Vite types and the ambient `.d.ts` files the app and packages
  compile with. `allowJs` lets tests import the `scripts/*.mjs` they cover with
  inferred types.
- `tests/tsconfig.workers.json` checks the tests that import `workers/tiles` or
  `workers/viewer` against `@cloudflare/workers-types`, and
  `tests/tsconfig.ai-proxy.json` the ones that import `workers/ai-proxy`
  against that worker's generated `worker-configuration.d.ts`. The Workers
  runtime types redeclare the DOM globals, so these tests cannot share the main
  program. A new test that imports worker source goes in the main project's
  `exclude` **and** one worker project's list; the script fails if an excluded
  test is in neither worker project.

Only errors in `tests/` count. A test's imports pull product source into the
program, and that source is checked by its own workspace's tsconfig; an error
it reports under the tests' settings (DOM-using `@geolibre/core` code under the
Workers types, say) is printed for information and not counted.

The limit works like the [lint warning ratchet](#lint-warning-ratchet):

- **A PR adds a type error in a test:** fix it. Build fakes against the real
  type: spread `DEFAULT_LAYER_STYLE` for a partial `LayerStyle`, use
  `tests/helpers/layer-fixtures.ts` for a layer, and cast a deliberately partial
  fake of a large interface (a MapLibre `Map`, a Cesium viewer) once through
  `unknown` in a small typed helper rather than at every call. Do not raise the
  limit.
- **A PR fixes type errors:** lower the limit to the new total the script
  prints, in the same PR.

Run `node scripts/check-test-typecheck.mjs --max-errors 0 --verbose` to list
every counted error, or `npx tsc --noEmit -p tests/tsconfig.json` for tsc's own
output.

## Boot bundle budget

`npm run build` fails when the JS the app entry imports statically (what
`index.html` modulepreloads before the shell mounts) grows past either boot
budget in `apps/geolibre-desktop/boot-budget.json`, or when it contains Cesium.
It also fails when the first view grows past its budget. The first view is the
boot set plus `App`'s static import graph: `main.tsx` imports `App`
dynamically, so it is not modulepreloaded, but nothing renders until it has
loaded. The check is `bootBundleBudgetPlugin` in
`apps/geolibre-desktop/vite-chunking.ts`. The first view does not count CSS or
the Clerk or Auth0 gate chunk, which `main.tsx` also loads before the first
render when a deployment configures one.

| Budget                | Limit                     | Measured when set |
| --------------------- | ------------------------- | ----------------- |
| `rawBytes`            | 3 MiB, minified           | ~2.2 MB           |
| `gzipBytes`           | 900 KiB, gzip level 9     | ~680 kB           |
| `firstView.rawBytes`  | 7 MiB, minified           | ~6.96 MiB         |
| `firstView.gzipBytes` | 2.25 MiB, gzip level 9    | ~2.22 MiB         |

The first-view budgets are the measured size rounded up to the next quarter
MiB, so they act as a tight ratchet: about 0.6% raw and 1.1% gzip headroom on
the report's figures when set. The Tauri, embed, store and no-CDN builds measured
the same or smaller before deck.gl left the first view. When a change makes the
first view smaller, lower them in the same PR.

Gzip is the closer proxy for what a browser downloads; raw is what it parses.
Most regressions trip both, because they come from a chunk-grouping change
that drags a whole lazy package (Cesium, DuckDB, a `maplibre-gl-*` plugin) onto
the boot path. The error lists the largest boot chunks. Fix the grouping in
`CODE_SPLITTING_GROUPS` / `manualChunks` rather than raising a budget; raise
one only after confirming the new eager code belongs at boot, and say so in the
PR.

`npm run bundle:report` (after a build) writes `bundle-report/bundle-report.md`
and `.json`: every JS/WASM asset in `dist/assets` with raw and gzip sizes, the
boot set read from the built `index.html` and the first view against their
budgets, and the size of each top-level `dist` entry. CI's build job uploads
it as the `bundle-report` artifact and appends the Markdown to the job summary,
so two runs can be compared without rebuilding.

### Workers do not share chunks with the main build

Vite bundles each `new Worker(new URL(...))` as a separate build, so anything a
worker imports is emitted again even when the main thread has the same module.
That once shipped h5wasm (libhdf5, ~4.8 MB) twice, once for the local NetCDF
reader and once inside `netcdf-remote.worker.ts`. The main build now emits h5wasm
as an explicit chunk and the worker imports it by URL
(`apps/geolibre-desktop/vite-plugins/shared-h5wasm.ts`), and the build fails if
anything but exactly one `hdf5_hl-*.js` is emitted. A new worker that
imports a large library should do the same, or accept the duplicate knowingly;
the bundle report makes a second copy easy to spot.

## Dependency updates and the audit allowlist

Dependencies are watched three ways: **Dependabot** (`.github/dependabot.yml`) opens
grouped weekly update PRs for npm, pip (backend + `python/`), cargo, and Actions;
CI runs `npm run audit:ci` (blocking, in the "Lint and type check" job) plus a
non-blocking `pip-audit` of the resolved backend *test* environment (in the "Backend
tests" job); and the **Supply chain** workflow (`.github/workflows/supply-chain.yml`,
on every PR, push to `main`, tag, release and weekly) writes a CycloneDX SBOM per
lockfile (`npm run sbom`, from `package-lock.json`, the sidecar's `uv.lock` and the
desktop `Cargo.lock`, lockfiles only, no install) and runs **blocking** audits of
what ships: `pip-audit --strict --no-deps` over the sidecar lock written out as
fully pinned requirement sets (one per version slot, because `uv.lock` can hold a
package at two versions), and `cargo audit` over the desktop lock, where
vulnerabilities fail and the unmaintained/unsound *warnings* on Tauri's GTK
bindings print without failing. `npm run audit:deps` runs the same gate locally
(`-- --only pip|cargo|npm`, `-- --skip-missing` when a tool is absent).
Vulnerabilities the pip and cargo gates may ignore live in
`scripts/audit-allowlist.json`, each with the same two-part reason as the npm
allowlist below and an expiry date after which the gate fails again. The shipped
Python lock is audited blocking while the test environment stays advisory because
the lock is exactly what the desktop and the image install, and its fix is a
`uv lock` upgrade in this repository, not an upstream transitive.

`audit:ci` is `scripts/audit-check.mjs`, a thin wrapper over `npm audit
--omit=dev` that still fails on every high/critical advisory _except_ the ones
listed in its `ALLOWLIST`. The wrapper exists because plain `npm audit` cannot
accept a single finding, so one unpatchable transitive advisory reddens every PR
until upstream ships a fix — which for an unmaintained leaf package may be never.
Only allowlist an advisory when there is **no patched version to upgrade to** and
the vulnerable code is **unreachable from a GeoLibre runtime path**, and say why on
both counts in the entry. Anything upgradeable gets upgraded instead. Stale entries
print a warning rather than failing, since the advisory database is a live service
and a transient omission must not redden an unrelated PR.

When the fix is a scoped `overrides` entry (such as `@loaders.gl/compression` →
`fflate`), npm 12 accepts it and `npm ls` then checks against the override's
range. The lockfile still lists the package's own declared dependency (`fflate:
0.7.4`), though, and npm keeps the old nested copy, so `npm ls` reports it as
`invalid`. Delete that package's
nested `node_modules/.../<pkg>` entries from `package-lock.json` (and from
`node_modules`), then run `npm install` again so it resolves them fresh. Confirm
with `npm ls <pkg>` before you commit.

If no other package already installs a copy that satisfies the override, npm
does not fetch one. It leaves the package out of the tree and `npm audit`
reports 0 vulnerabilities, which looks like a fix but isn't. That is why the
`texture-compressor` → `image-size@^2.0.4` override needed a hand-written lock
entry: `version`, `resolved`, `integrity`, `license`, `bin` and `engines`, taken
from `npm view <pkg>@<version> --json` (npm 12 wraps that output in an array).
Check a fresh `npm ci` with `npm ls <pkg>` before you commit. That override
patches GHSA-w3rx-r6r6-pgpr and GHSA-5p2g-fcmc-qvqq, but image-size 2.x takes a
buffer rather than a path, so texture-compressor's own CLI can no longer read
image sizes. GeoLibre never runs it: only `@loaders.gl/textures`'
`encodeImageURLToCompressedTextureURL`, a Node-only encoder, spawns it via
`npx`. Drop the override once loaders.gl stops depending on texture-compressor
(4.5.x already makes it a peer).

## Publishing `@geolibre/core` and `@geolibre/map`

Both are published to npm by `.github/workflows/publish-packages.yml` on each
GitHub Release, alongside `@geolibre/embed`. Their checked-in
`main`/`types`/`exports` point at TypeScript **source**, because that is how the
monorepo consumes them: Vite, `tsc` and tsx all resolve `./src/index.ts` through
the package's own `exports`, so `npm run dev` and
`node --import tsx --test tests/<name>.test.ts` need no build step.

The npm tarball ships `dist` instead, and npm cannot express that split on its
own: unlike pnpm and Yarn it deliberately **ignores entry fields nested under
`publishConfig`** (npm/cli#7586), so a manifest that only states its dist entries
there publishes `./src/index.ts` to consumers who never receive `src`. The
published entries therefore live under `publishConfig`, and
`scripts/prepare-npm-package.mjs` hoists them (and pins the `"*"`
`@geolibre/core` dependency to the release version) just before `npm publish`.

Point those top-level fields at `dist` and every frontend test that imports a
`@geolibre/map` subpath fails with `ERR_MODULE_NOT_FOUND`, because `dist` is
gitignored and nothing builds it before the suite.
`tests/prepare-npm-package.test.ts` guards both halves, including that each
published path is one the package's own `tsdown` entries actually emit
(`--format esm --dts` writes `<entry>.mjs` and `<entry>.d.mts`, **not** `.d.ts`).
The release workflow does build both packages, but a green build proves only that
the bundles were written, not that every path the manifest publishes names one of
them, so nothing else would notice that drift.

## The bundled sidecar lockfile

`backend/geolibre_server/uv.lock` **is committed** (the root `.gitignore` ignores
`uv.lock` everywhere else and negates it for this one path). That project is
bundled into the desktop installers and launched with
`uv run --frozen --project <resource dir>` from `src-tauri/src/sidecar.rs` and
`jupyter.rs` — a
directory the user cannot write (`C:\Program Files\…`,
`/usr/lib/GeoLibre Desktop/…`). Ship it lockless and uv resolves, then tries to
_write_ `uv.lock` there, fails with "Permission denied" and exits 2 — which reaches
the user as "Jupyter server exited before it was ready (exit code: 2)" with the
cause invisible.

So: any edit to that `pyproject.toml`'s dependencies must land with a refreshed
lock (`uv lock --project backend/geolibre_server`). CI's "Check the bundled sidecar
lockfile is in sync" step (`uv lock --check`) fails if they drift.

The launch also passes `--python 3.12` (`SIDECAR_PYTHON_VERSION`), the default
version of the Whitebox and conversion runtimes and the one CI tests. Without it uv
picks the newest Python available, and `--frozen` then fails outright if a locked
package has no compatible wheel or usable source distribution for it
(`psycopg-binary` on 3.15 did). Moving the pin rebuilds users'
`sidecar-server` and `jupyter-server` environments, dropping anything they
`%pip install`ed, and that first launch needs network access unless the
interpreter and packages are already present, so mention it in the release notes
and check the lock has wheels for the new version on every
platform first.

## Credentials must never reach a redistributable build

Anything we hand to someone else — the Jupyter wheel above all — must carry no
credential of ours. Three properties of this build make that easy to get wrong,
and every guard below blocks one of them.

1. `apps/geolibre-desktop/vite.config.ts` bridges bare shell vars into their
   `VITE_` names — `GOOGLE_MAPS_API_KEY` → `VITE_GOOGLE_MAPS_API_KEY`, and the
   same for `MAPBOX_TOKEN` and `CESIUM_TOKEN`. Convenient for local testing;
   it also means the build machine's shell is build input.
2. Something in the graph reads `import.meta.env` as a **whole object**. Vite
   cannot tell which keys such a read wants, so it stops replacing per key and
   inlines the entire env record — every `VITE_` var on the build machine — into
   every chunk that read reaches. Ours was `packages/core/src/runtime-env.ts`;
   the one we cannot fix is `@clerk/shared`'s `getEnvVariable.mjs`, which does
   `import.meta.env[name]` with a computed name, so the inlined record lands in
   the `ClerkGate-*.js` chunk.
3. `python/hatch_build.py` skips each frontend build when its staged output
   (`static/app/index.html` or `static/mcp/show-map.html`) already exists and
   `GEOLIBRE_FORCE_JS_BUILD` is unset. A local `python -m build` can therefore
   package assets left by earlier `npm run build:embed` / `npm run build:mcp-app`
   runs, with no JavaScript running at all.

### The rules now

- **`BUILD_ENV_KEYS`** in `vite.config.ts` is the allowlist of `VITE_` names that
  may reach a bundle. `pruneBuildEnv()` deletes every other `VITE_` var from
  `process.env` before Vite reads it. Adding a new build-time var means adding it
  here — otherwise it silently resolves to undefined.
- **`CREDENTIAL_ENV_KEYS`** is the subset that authenticates as, and bills to,
  whoever ran the build. In a _redistributable_ build these are blanked to `""`
  (blanked, not deleted, so a `.env` file cannot reintroduce them). A build is
  redistributable when `GEOLIBRE_EMBED=1` (the Jupyter wheel) or
  `GEOLIBRE_STRIP_CREDENTIALS=1`.
  The web deploy is **not** redistributable: it is our own site using our own
  referrer-restricted keys, and it keeps them.
- Public-by-design identifiers stay in every build: the Clerk _publishable_ key,
  the Auth0 client ID and domain, the GEE OAuth client ID, the GA measurement ID.
  `publish-python.yml` deliberately injects the GEE client ID into the wheel.
- Prefer `getBuildEnvironment()` from `@geolibre/core` over reading
  `import.meta.env` yourself. A whole-object read re-opens cause (2) for every
  chunk it reaches, and nothing in the type system will tell you.

Each stripped credential resolves through `getRuntimeEnvironment()`, which
overlays `window.__GEOLIBRE_RUNTIME_ENV__` from Settings → Environment variables.
So a wheel user supplies their own token and the affected surfaces degrade as
documented: Mapbox prompts in the basemap API-keys view, the 3D globe loses
terrain and Ion imagery (the pane itself still works), Protomaps basemaps are
hidden.

### The scan

`scripts/scan-credentials.mjs` verifies the **output**. A build run by hand can
satisfy every rule above and still be wrong, and a third-party asset dropped into
the tree can arrive with a key already inside it — neither is visible from the
config. It runs in two places:

- `scripts/build-embed.mjs`, before staging `dist-embed` into the Python package.
- `python/hatch_build.py`, before packaging any wheel or sdist — including the
  stale-assets path (3) above, which no JS-side guard can cover. This one needs
  no Node.

Both read `scripts/credential-patterns.json`, so the JS and Python scanners
cannot drift; the file is force-included into the sdist so an sdist → wheel build
is gated too. `tests/credential-scan.test.ts` covers it.

To scan any built directory by hand:

```bash
node scripts/scan-credentials.mjs apps/geolibre-desktop/dist-embed
```

### When the scan fires after a dependency bump

`allowedValueHashes` in `credential-patterns.json` holds the SHA-256 of values
that match a pattern but are public by design — currently CesiumJS's built-in
default Ion token, which ships inside `cesium` and appears in every build. A
Cesium upgrade changes that token, so the guard will fire on the new one.

That is intended. Decode the payload before doing anything: CesiumJS's has
`sub: "CesiumJS"` and `iss: "https://api.cesium.com"`. Only once you have
confirmed it is the vendor's own token, replace the hash. Never add a hash to
silence a finding you have not decoded — the whole point of the list is that it
is short and every entry was checked.

Bundled plugin drop-ins under `apps/geolibre-desktop/public/plugins/<id>/` are
scanned too. They are third-party build artifacts that are not committed here, so
a hardcoded key inside one is fixed in that plugin's own repository, never by
allowlisting it. Note that removing such a drop-in does not clean a `dist/` built
while it was present: Vite copies `public/` into the output and only clears that
output when a build actually runs. Rebuild, or delete the stale directory.

## Generated files and cross-file sync

- **The network endpoints page.** [`network-endpoints.md`](network-endpoints.md)
  lists every external host the app contacts, by hand. A change that adds one
  (a basemap, plugin, relay route in `workers/tiles`, CDN asset, or default
  service), including a `maplibre-gl-*` bump that brings a new host, updates
  that page in the same PR and marks the host default or opt-in.

- **Native PostGIS tile concurrency.** `MAX_TILES_IN_FLIGHT` in
  `apps/geolibre-desktop/src/lib/postgis-tiles-url.ts` caps tile requests per
  connection at the Rust pool size, `POOL_SIZE` in
  `src-tauri/src/postgis_tiles.rs`, so surplus tiles wait where MapLibre can
  still cancel them. Change both together; `tests/postgis-tiles-url.test.ts`
  reads the Rust constant and fails on drift.

- **The open data gallery.** [`gallery.md`](gallery.md) and the "Open data
  showcase" teaser on [`demos.md`](demos.md) (between the
  `<!-- demo-gallery-teaser -->` markers) are generated from
  `scripts/demo-gallery.json`: the themes, the featured demos, and one entry per
  demo (slug, title, theme tag, caption, data credit). Edit the JSON, run
  `npm run gallery`, and commit both files; `npm run gallery:check` (part of
  `npm run ci`) fails on drift. Each entry's screenshot must already be at
  `https://assets.geolibre.app/images/<slug>.webp` (opengeos/geolibre-assets),
  and its `theme` should match the tag on its share.geolibre.app project.
- **The built-in plugin reference.** The table on
  [`user-guide/plugins.md`](user-guide/plugins.md) (between the
  `<!-- plugin-reference:start/end -->` markers) is generated by
  `scripts/gen-plugin-reference.mjs`. It reads the plugin list and order from
  `BUILT_IN_PLUGIN_METADATA` in `packages/plugins/src/builtin-plugin-metadata.ts`,
  including each plugin's `id` and `name`, the display name from `en.json`'s
  `toolbar.plugin`, the menu location from `PluginsMenu.tsx` and the
  `WEB_SERVICE_PLUGIN_IDS`/`DGGS_PLUGIN_IDS` groups, and the `?plugin=` link
  name from the `plugin-deep-link.ts` rules. Only the one-line description (and
  a `menu` for a plugin `PluginsMenu` hides) is hand-written, in
  `scripts/plugin-reference.json`. After registering, renaming, or regrouping a
  built-in plugin, add its entry, run `npm run plugins:docs`, and commit both
  files. `tests/plugin-reference-docs.test.ts` and `npm run plugins:docs:check`
  (part of `npm run ci`) fail on drift, and the generator itself fails on a
  registered plugin with no description.
- **Processing tool metadata.** Names, descriptions, group labels, parameter
  labels/help and select options live in registries with no i18n access, so the
  dialogs resolve them through
  `apps/geolibre-desktop/src/lib/processing-tool-i18n.ts` and fall back to the
  registry's own English string. For the four small bundled registries,
  `en.json`'s `processing.toolMeta`/`processing.toolGroup` subtrees are the
  **generated** baseline translators work from. After adding or renaming one of
  those tools, parameters, or select options, run `npm run i18n:tools` and commit
  the result; CI fails on drift. Whitebox's much larger metadata is deliberately
  absent from all bundled locales and comes from optional, validated packs at
  `languages.geolibre.app` (or local file import); do not add
  `processing.toolMeta.whitebox`, `processing.whitebox.categories`, `menuTool`, or
  `menuSubcategory` back to a bundled locale.
- **The agent skill.** `skills/geolibre/` is a _user-facing_ agent skill — a
  `SKILL.md` plus `references/` that teaches an external AI agent to author
  `.geolibre.json` projects through `geolibre-mcp`, the Python package, or
  hand-written JSON. It is not for contributors working on GeoLibre itself. It
  restates things that live elsewhere: the MCP tool surface
  (`python/src/geolibre/mcp/server.py`), the basemap/color-ramp/legend catalogs
  (`python/src/geolibre/basemaps.py`, `color_ramp.py`, `legends.py`), the project
  schema ([Project Format](project-format.md)), and the embed parameters
  ([Embedding](user-guide/embedding.md)). `python/tests/test_agent_skill.py`
  guards the parts that can be checked mechanically: every registered MCP tool
  must appear in the tool reference, every tool and `Map` method the skill names
  must exist, and the basemap, color-ramp, legend-preset, layer-type, frontmatter,
  and reference-file lists must match their sources. It cannot check prose, so a
  changed size cap, limit, or behavioral caveat still has to be carried over by
  hand — update the skill in the same PR. A stale caveat sends an agent down a
  path that no longer works, with no failure anywhere.
- **The digitizing skill.** `skills/geolibre-digitize/` drives a running
  GeoLibre from outside to trace features from imagery in the Geo Editor. It
  holds no reference to the map or the editor; it uses what an embedding page
  and a person have. Over the `?embed=1` bridge it sends `getView`, `flyTo`,
  `listLayers`, `addTileLayer`, `addCogLayer`, `setStyle` and
  `getDrawnFeatures`, plus `geolibre:request-state` and `geolibre:load-project`
  to set `preferences.map.geoEditor`, and it finds the Sketches layer by
  `metadata.sourceKind`; `tests/digitize-skill.test.ts` fails when one of those
  commands stops being a scripting handler or `SKETCHES_SOURCE_KIND` changes.
  Everything else is a click on DOM that `maplibre-gl-geo-editor` renders,
  which no test can see:
  `.geo-editor-tool-button[data-mode]` with modes `polygon`, `line`, `marker`,
  `select` and `delete`, the `--active` modifier, the "Clear selection" button
  by `title`, and the Feature properties form
  (`.geo-editor-attribute-panel`, its `--hidden` modifier and `-close` button,
  inputs by `name`, `[data-save-btn]`). It also relies on a sketch's `id`
  surviving into `getDrawnFeatures`, on Select then Delete removing the
  selection, and on the map element being `.maplibregl-map` with the app's
  `button[aria-label="GeoEditor"]` to open the toolbar. After bumping
  `maplibre-gl-geo-editor` or changing any of these, run the skill once against
  a local build (`open --app http://localhost:5173 --headless`, a `draw` with a
  `replace`, a `tag`, a `delete`).

## Module architecture and monolith boundaries

Large multi-concern modules are decomposed by domain with thin entry-point barrels so existing import paths stay backward compatible while keeping individual files focused and reviewable:

- **Core type definitions (`packages/core/src/types/`).** `packages/core/src/types.ts` is a thin barrel re-exporting domain modules under `packages/core/src/types/`: `constants.ts` (project constants and defaults), `style.ts` (layer styles, labels, color ramps, classification, legend, and blend modes), `layer.ts` (layer configs, metadata, and level filters), `view.ts` (map view, controls, terrain, and print layouts), `storymap.ts` (story map config and chapters), `processing.ts` (processing pipelines and parameters), and `project.ts` (root project document, bookmarks, preferences, and snapshots). Keep new types in the matching domain module and re-export through `packages/core/src/types/index.ts`.
- **Desktop project file actions (`apps/geolibre-desktop/src/hooks/project-file-actions/`).** `useProjectFileActions.ts` coordinates project lifecycle actions while delegating pure helpers (`import-helpers.ts`), shared parameter/return interfaces (`types.ts`), external project imports (QGIS `.qgs`/`.qgz` and ArcGIS Pro `.aprx` in `useExternalProjectImports.ts`), and project export flows (`useProjectExports.ts`).
- **Backend server API (`backend/geolibre_server_api/geolibre_server_api/`).** `main.py` wires FastAPI routes and re-exports symbols for compatibility, while Pydantic request/response schemas live in `schemas.py`, object/filesystem storage helpers live in `storage.py`, SQLite/Postgres schema bootstrap and migrations live in `db_migrations.py`, and security/rate-limit middleware lives in `middleware.py`.
- **Python MCP server (`python/src/geolibre/mcp/`).** `server.py` owns server setup and project-authoring tools, while shared validators and constants live in `_helpers.py`, MCP Apps interactive preview and write-back tools live in `_preview_tools.py`, and desktop relay live tools live in `_live_tools.py`.
- **Renderer adapter boundary (`packages/map/src/map-engine.ts`).** Non-MapLibre engines (Mapbox, Cesium, ArcGIS) implement the capability-gated `MapEngine` interface (`getCapabilities()`, `getLayerSupportMatrix()`). Upstream-internal seams (such as MapLibre camera/painter shims and upstream DOM/bundle contracts) stay isolated in dedicated compatibility modules and are verified automatically by `tests/upstream-contracts.test.ts` on dependency upgrades.
