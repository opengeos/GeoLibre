# Processing Tools

The **Processing** menu collects GeoLibre's analysis and conversion tools. It holds **two separate toolboxes** ([why](#two-toolboxes-in-one-menu)), plus the [SQL Workspace](sql-workspace.md), [Python Console](python-console.md), [AI Assistant](ai-assistant.md), and [AI Segmentation](segmentation.md), which have their own pages.

![The Processing menu, with the Whitebox categories above the separator and the GeoLibre Toolbox below it](https://assets.geolibre.app/images/geolibre-processing-menu.webp)

## Two toolboxes in one menu

This is the single most common source of confusion in the Processing menu, so it is worth reading before anything else.

The menu is laid out like this:

```text
Processing
├─ AI Assistant
├─────────────────────────
├─ Whitebox Toolbox        ← opens the toolbox dialog
├─ Conversion       ▸  ┐
├─ Hydrology        ▸  │
├─ LiDAR            ▸  │
├─ Network          ▸  │
├─ Projection       ▸  ├  the same toolbox, browsable
├─ Raster           ▸  │  by category (1,000+ tools)
├─ Remote Sensing   ▸  │
├─ Terrain          ▸  │
├─ Vector           ▸  ┘
├─────────────────────────
├─ GeoLibre Toolbox ▸      ← GeoLibre's own built-in tools
│   ├─ Conversion         ▸
│   ├─ Vector             ▸
│   ├─ Network            ▸
│   ├─ Spatial Statistics ▸
│   ├─ Raster             ▸
│   ├─ DGGS               ▸
│   ├──────────────────────
│   ├─ Geocode Addresses
│   ├─ Batch tools
│   ├─ AI Segmentation
│   ├─ Object Detection
│   └─ Segment Everything
├─────────────────────────
├─ Model Builder
├─ Object-Based Analysis
├─ SQL Workspace
├─ Python Console
├─ Jupyter Notebook
├─ Dashboard
├─ History
├─ Planetary Computer
└─ Earth Engine
```

The block between the first and second separators belongs to the **Whitebox Toolbox**; everything under **GeoLibre Toolbox** is GeoLibre's own. Because both toolboxes cover vector, raster, conversion, and network work, several category names appear twice. They are not duplicates, and they do not open the same thing:

| | **Whitebox Toolbox** | **GeoLibre Toolbox** |
| --- | --- | --- |
| Where in the menu | The **Whitebox Toolbox** item and the nine category submenus directly below it | The **GeoLibre Toolbox** submenu below the separator |
| What it contains | 1,000+ tools: the [Whitebox Next Gen](https://github.com/opengeos/Whitebox-Next-Gen-ArcGIS) suite plus GeoLibre's own Rust tools from [geolibre-rust](https://github.com/opengeos/geolibre-rust) | GeoLibre's built-in tools, written for this app |
| Categories come from | The tool manifests, [generated automatically](#whitebox-toolbox) | Hand-curated for this app |
| What clicking a tool opens | One shared dialog, with the tool preselected and its form built from the tool's parameter manifest | A purpose-built dialog per tool family (Vector tools, Raster tools, Conversion, …) |
| Where it runs | WebAssembly in the browser by default, optionally the [Python sidecar](#the-python-sidecar) | Turf.js or Pyodide in the browser, or the Python sidecar, depending on the tool |
| Input | A map layer or a file | Usually a layer already on the map |

### The two paths that look alike

The pair that trips people up most often:

- **`Processing → Vector → GeoLibre (WASM)`** lists the several hundred **vector tools GeoLibre contributes to the Whitebox toolbox**. They are compiled from [geolibre-rust](https://github.com/opengeos/geolibre-rust) to WebAssembly and sit in the same catalog as the Whitebox Next Gen tools, so the menu groups them under a `GeoLibre (WASM)` subheading to show where they came from. The same subheading appears under Conversion, Raster, Hydrology, and LiDAR. Every one of these opens the **Whitebox Toolbox dialog**.
- **`Processing → GeoLibre Toolbox → Vector`** opens GeoLibre's own [Vector tools dialog](#vector): buffer, clip, spatial join, and the rest of the [list below](#vector), with an engine picker (Turf.js, GeoPandas sidecar, or Pyodide).

So the first is *"the vector part of the Whitebox toolbox, filtered to the tools GeoLibre wrote"*, and the second is *"GeoLibre's own vector toolbox"*. Both exist because they are different implementations with different strengths, not because one is a copy of the other.

A few individual **tool** names collide the same way. `Processing → Conversion → GeoLibre (WASM) → Vector to PMTiles` is a WASM catalog tool that opens the Whitebox Toolbox dialog; `Processing → GeoLibre Toolbox → Conversion → Vector to PMTiles` is the Conversion dialog documented [below](#conversion), with its own file pickers and zoom, compression, and layer-name options. `Raster to PMTiles` appears in both places too. When a step in these docs or a tutorial names a Conversion tool, it means the GeoLibre Toolbox one.

!!! tip "Which one should I use?"
    Start with **GeoLibre Toolbox** for everyday work on layers already on the map: fewer tools, guided dialogs, and a choice of engine. The analysis tools add their result to the map as a new layer; the Conversion tools write a file instead. Reach for the **Whitebox Toolbox** when you need something the GeoLibre Toolbox does not have, which is most terrain, hydrology, remote sensing, and LiDAR analysis, or a specific named tool from the full catalog.

!!! warning "The dialog's Source filter is a third, narrower thing"
    Inside the Whitebox Toolbox dialog, the **source** dropdown offers *All sources / GeoLibre tools / Whitebox tools*. That filter splits the **Whitebox toolbox catalog only** by who wrote each tool. "GeoLibre tools" there means the same WASM tools that the menu labels `GeoLibre (WASM)`. It never shows the GeoLibre Toolbox dialogs, which are not in that catalog at all.

## GeoLibre Toolbox

GeoLibre's own tools, under **Processing → GeoLibre Toolbox**.

### Vector

**Processing → GeoLibre Toolbox → Vector** opens the Vector tools dialog. Pick a tool from the list, choose the input layer and parameters, select an [engine](#engines), then **Run**. Output appears as a new layer.

!!! tip "Skipping the dialog"
    Several of these are also one click away from the **Quick analysis** submenu. Right-clicking the map runs a buffer or a drive- or walk-time isochrone on the clicked point; the submenu on a layer row runs a buffer, centroids, convex hull, or bounding box over the whole layer. See [Right-click quick actions](map-controls.md#right-click-quick-actions).

!!! note "Geodesic or planar?"
    Every tool states how it measures, so a number can be compared with the right reference:

    - **Geodesic (ellipsoidal)**: *Buffer* (JSTS on GeographicLib geodesics, so a 500 m buffer is 500 m on the ground anywhere on the body), the vector geometry tools' lengths and distances (`geodesicDistance` on the active ellipsoid), *Create routes* M values, the Measure tool and the Field Calculator by default, and the raster tools' ground cell areas.
    - **Spherical (great-circle)**: the Spatial Statistics distances, on the body's mean radius; they differ from geodesic values by up to about 0.3 %.
    - **Planar (grid)**: only where you ask for it: the Measure tool's **Method ▸ Planar** and the Field Calculator's `"planar"` argument, on the map's projected CRS or the UTM zone of the first vertex.
    - **Not a measurement**: the overlay and construction tools (*Intersection*, *Union*, *Difference*, *Dissolve*, *Convex hull*, *Simplify*, *Voronoi*, *TIN*) build geometry in lon/lat; their results are then measured by whichever method you choose.

**Geometry**

| Tool | Description |
| --- | --- |
| **Buffer** | Create a buffer polygon around each feature by a fixed distance. Pick the side (outside, inside, or both), and optionally dissolve the buffers into a single attribute-less feature. |
| **Centroids** | Compute the centroid point of each feature. |
| **Convex hull** | Compute the convex hull enclosing all features. |
| **Dissolve** | Merge polygon features into a single geometry, optionally grouped by a field. |
| **Bounding box** | Compute the rectangular envelope of all features. |
| **Simplify** | Reduce the number of vertices using Douglas-Peucker. |
| **Reproject** | Reinterpret a layer's coordinates as a source CRS and transform them to WGS84 so they display in the right place. Needs the Sidecar or Python engine. |
| **Explode** | Split multipart geometries into single-part features, one per part, keeping the parent's attributes. |
| **Aggregate by attribute** | Dissolve features sharing an attribute value into one geometry per group, with a summary statistic. |
| **Smooth** | Round the corners of lines and polygons with Chaikin's algorithm (this *adds* vertices, unlike Simplify). Z values are preserved. |
| **Extract vertices** | Turn every vertex of a line or polygon layer into a point feature, keeping the parent's attributes. |
| **Points along geometry** | Place points at a fixed spacing (or a fixed count) along each line or polygon boundary. |
| **Regular grid** | Generate a rectangular grid (fishnet) over the map view, a layer's extent, or a manual bounding box. |
| **Voronoi / Delaunay** | Build a Voronoi diagram (one polygon per point, clipped to the points' extent) or a Delaunay triangulation from a point layer. |
| **Cell-site coverage** | Build antenna sector polygons from point sites using azimuth, radius, and beamwidth read from fields or fixed values. |
| **Decode polyline** | Decode encoded polyline strings (precision 5 or 6) from an attribute field into a LineString vector layer. |
| **Encode line to polyline** | Encode LineString and MultiLineString geometries into an encoded polyline string stored in a new attribute field. |

**Overlay**

| Tool | Description |
| --- | --- |
| **Clip** | Clip the input layer to the area covered by an overlay layer (keeps input attributes). |
| **Intersection** | Keep only the areas where both polygon layers overlap (merges attributes from both). |
| **Difference** | Remove the overlay layer's area from the input layer (keeps input attributes). |
| **Union** | Merge two polygon layers into a single combined geometry (attributes are not preserved on either engine). |

**Join**

| Tool | Description |
| --- | --- |
| **Spatial join** | Attach attributes from a join layer to each input feature based on a spatial relationship (intersects, within, or contains). Choose an *inner* join to keep only matched features or a *left* join to keep all input features. Works with any geometry type. |
| **Attribute join** | Attach attributes from a join layer (a table) onto each input feature where a key field matches — no geometry involved (e.g. join census stats to boundary polygons by FIPS code). One-to-one: the first matching join row wins. Choose which fields to bring over, and an *inner* join (keep only matched) or *left* join (keep all input). |
| **Summarize within** | Count the features of another layer that intersect each polygon (points and lines count when they touch its boundary; a polygon feature counts only when it overlaps by a positive area, so edge-only contact is excluded), summarize a numeric field (sum, mean, min, max), and, when that layer has polygons, measure how much of each polygon they cover without double-counting. When the layer mixes points and polygons, the coverage columns reflect only its polygons. Overlaps below a set share of a polygon can be ignored. |

**Select**

| Tool | Description |
| --- | --- |
| **Select by value** | Extract features whose attribute matches a condition into a new layer. Pick a field, an operator (=, ≠, >, ≥, <, ≤, contains, starts with, is empty, is not empty) and a value. Comparisons are numeric when both sides are numbers, otherwise text. |
| **Select by location** | Extract features by their spatial relationship to a second layer (intersects, within, contains, or disjoint) into a new layer. Works with any geometry type. |
| **Random extract** | Extract a random subset of features into a new layer, sized by a feature count or a percentage of the input. |

**Movement & time**

| Tool | Description |
| --- | --- |
| **Trajectory speed** | Order points by time per target and connect consecutive fixes into segments carrying distance, duration, and speed. |
| **Detect stops** | Find where a target dwells: runs of consecutive fixes staying within a distance for at least a minimum duration. One point per stop. |
| **Space-time proximity** | Find pairs of points close in both space and time (two targets meeting, say). Outputs a line per qualifying pair with the distance and time gap. |

**Data management**

| Tool | Description |
| --- | --- |
| **Merge layers** | Combine several layers into one, through a multi-layer picker that unites their attribute schemas and can record each feature's source layer in a new field. |

**Linear referencing**

| Tool | Description |
| --- | --- |
| **Create routes** | Add M (measure) values to lines, either their cumulative geodesic length (in metres, kilometres, feet, or miles) or a range read from start and end measure fields. Each route gets `route_id`, `m_from`, and `m_to` fields. |
| **Locate features along routes** | For each point, find the nearest route within a search radius (or every route within it) and record `route_id`, `measure`, and `distance_m`. |
| **Dynamic segmentation** | Place an event table on routes: selecting a To measure field applies to the whole table and creates segments; rows without a numeric To value are skipped. Leaving To empty creates point events, and equal From/To values also create points. Event attributes are kept. |

M values are stored as the fourth ordinate of each position, `[lng, lat, z, m]`, with `z` set to 0 when the line had no elevation, so a measure is never read as a height. They survive saving the project and exporting GeoJSON. Other export formats may mark zero-Z placeholder routes as 3D and do not guarantee M preservation, and a 2D route's zero Z placeholder is not a measured elevation. Keep a project or GeoJSON copy when measures must be preserved. Tools that rebuild geometry (other vector tools, the GeoEditor) drop them, so run **Create routes** again after reshaping a route. Locating and segmenting on a line without M values measures it by length in metres.

**Data quality**

| Tool | Description |
| --- | --- |
| **Check validity** | Find features with invalid geometry (self-intersecting rings, holes outside shells, …) and mark them on the map. |
| **Fix geometries** | Repair invalid geometries with `ST_MakeValid`; valid features pass through untouched. |
| **Check topology rules** | Validate a layer against topology rules (overlaps, gaps, self-intersections, dangles) and mark each violation. |
| **Fix topology** | Snap nearly-connected line endpoints, fix dangles, and project points onto lines. Free ends with nothing nearby are left alone. |
| **Fix polygon overlaps** | Give every area covered by more than one polygon to exactly one of them (the largest, the smallest, the first in the layer, or the highest or lowest value of a priority field) and cut it out of the rest. A polygon covered completely is removed. |
| **Fill polygon gaps** | Merge each gap enclosed by the layer's polygons (up to a maximum area) into the neighbour sharing the longest boundary with it. Holes inside a single polygon are left alone. |

#### Engines

The vector tools run on one of three engines, selectable in the dialog (a few, such as Reproject, need the Sidecar or Python engine):

- **Client (Turf.js)**: runs entirely in the browser. No setup, works offline, and operates on the layer's GeoJSON.
- **Sidecar (GeoPandas)**: runs on the optional Python sidecar for projection-aware results, backed by GeoPandas and Shapely. The dialog falls back to the client engine when the sidecar's optional `vector` extra is not installed.
- **Python (Pyodide)**: runs the same GeoPandas/Shapely code as the sidecar, but **entirely in your browser** via [Pyodide](https://pyodide.org) — no server, so it works on the web build and the public demo too. The first run downloads the Python runtime once (a few tens of MB, fetched lazily from a CDN, so an internet connection is needed the first time); later runs reuse the warmed-up runtime. Because it shares the sidecar's Python, results match the Sidecar engine. By default the runtime loads from the public jsDelivr CDN, which is a trust assumption: a tampered CDN response would run unverified (Pyodide loads its own `pyodide.asm.js`/WASM internally, so a subresource-integrity check on the entry script alone is not sufficient). For production or offline use, **self-host** the runtime by pointing `VITE_PYODIDE_INDEX_URL` at a mirrored copy of the Pyodide distribution, which removes the CDN dependency entirely.

See the [Vector Analysis tutorial](../tutorials/vector-analysis.md).

### Raster

**Processing → GeoLibre Toolbox → Raster** opens the Raster tools dialog. The classic tools run on the rasterio Python sidecar: they take a file path in and write a file path out, then add the result to the map.

![The Raster tools dialog, with the tool list at the top and the engine picker above the parameters](https://assets.geolibre.app/images/geolibre-raster-tools.webp)

Every raster tool also offers a **Client (browser)** engine that computes on the loaded raster with no sidecar at all. These computations are supported by the web and mobile runtimes. The engine picker in the dialog shows which engines a tool accepts, and the line beneath it says what the selected one will do. The browser engine follows the sidecar's algorithms (GDAL's warp kernels and output grid for Reproject and Resample, GDAL's rasterization rules for Clip by mask layer and Zonal statistics, ContourPy's marching squares for Contour, the same IDW and kriging pipeline for Interpolation), and a parity test replays sidecar outputs against it. A few inputs stay sidecar-only, and the browser engine says so when it meets them: a Reproject target that is not an EPSG code, Mosaic inputs on different pixel grids, zonal statistics over line zones, and a kriging system that is singular (for example, duplicate sample locations). The 3D terrain analysis, Change detection and SAR tools run in the browser only. The browser engine computes on a background thread, so the map stays usable during a long run: the dialog shows a progress bar (counting sun positions for the Building shadows day modes) and a **Cancel** button that stops the run. Reading the inputs before the run and encoding a raster result for the map afterwards still happen on the page.

Browser interpolation also enforces a 200-million-operation work estimate,
including point/grid comparisons and the kriging dense solve. This can limit a
request below the separate point or cell caps. Thin the points, use a coarser
pixel size, or select the sidecar for larger kriging jobs. Transition-matrix
outputs require codes within the exact Float32 integer range (up to 16,777,216);
reclassify larger labels to smaller non-negative integers first.

Floating browser change, interpolation, warp, and mosaic outputs use NaN for
NoData, preserving valid finite values such as `-9999`. Clip by mask also uses
NaN when the source has no declared NoData. Browser masks support polygon and
point geometries; use the sidecar for line masks or line zones. Mosaic requires
matching known EPSG codes and aligned pixel sizes.

Warp and mosaic buffers have a 256 MiB allocation budget that includes
all bands, warp scanline scratch, and mosaic validity flags. Contouring accepts at most 8 million
pixels, 10,000 levels, 50 million level/pixel visits, and 250,000 output segments.
Increase the interval or crop the raster when these limits are reached.
Warp, polygonization, and contour computation run on a background thread like
the other browser tools, so a large job keeps the interface responsive and
Cancel stops it. Where Web Workers are unavailable the browser engine falls
back to running inline on the page, which pauses the interface until the
computation returns and cannot be cancelled mid-run; use a smaller input or the
sidecar engine there.

Browser polygonization accepts at most 8 million pixels and 250,000 directed
boundary edges. Noisy classified rasters can reach the edge budget well below
the pixel limit. Crop or simplify them, or select the sidecar.

Speckle filtering counts every input band against its work and scratch-memory
budgets before copying the raster. The shared input preflight also reserves
all output bands, including the three channels of SAR RGB.
GeoJSON inputs have a separate 32 MiB limit before text decoding and JSON
parsing. File pickers also reject larger GeoJSON files before reading their
bytes when the size is available. Use a smaller vector input or the sidecar
engine for larger masks, zones, or interpolation samples.

Polygon and contour downloads from a custom projected CRS are transformed to
WGS84. An image without a CRS can produce an unreferenced vector download with
an explicit null CRS; it is not added to the geographic map.
Explicit unsupported GeoJSON CRS declarations are rejected with sidecar guidance.
PixelIsPoint input tie points are normalized to pixel corners internally and
restored on export, preserving sample centers through reprojection.

In deployments with restricted capabilities, classic raster command entry
points retain their existing `processing:run` and `processing:sidecar`
requirements. The dialog checks current permissions before probing, starting,
or running the sidecar, including after switching tools. Browser execution
requires `processing:run`. Browser-only SAR and change groups are available
on mobile; the sidecar engine requires the desktop app and its permission.

**Terrain**

| Tool | Description |
| --- | --- |
| **Hillshade** | Compute a shaded-relief raster from an elevation model. |
| **Slope** | Compute slope (steepness) from an elevation model. |
| **Aspect** | Compute aspect (compass direction of the steepest slope) from an elevation model. |

**Reproject**

| Tool | Description |
| --- | --- |
| **Reproject** | Warp a raster to a different coordinate reference system. |
| **Resample** | Resample a raster to a different pixel size (resolution). |

**Clip**

| Tool | Description |
| --- | --- |
| **Clip by extent** | Crop a raster to a bounding box (in the raster's CRS). |
| **Clip by mask layer** | Clip a raster to the geometries of a vector mask file. |

**Raster to Vector**

| Tool | Description |
| --- | --- |
| **Polygonize** | Convert a raster band into vector polygons grouped by pixel value. |
| **Contour** | Generate contour lines from an elevation model. |

**Vector to Raster**

| Tool | Description |
| --- | --- |
| **Interpolation (IDW / Kriging)** | Interpolate a point layer's numeric attribute into a continuous raster surface using inverse distance weighting or ordinary kriging. The output grid spans the points' extent at the chosen pixel size, in the layer's CRS. |

**Analysis**

| Tool | Description |
| --- | --- |
| **Zonal statistics** | Summarize raster values within each polygon of a zone layer. |
| **Raster calculator** | Evaluate an expression across one or more aligned rasters. |
| **Spectral index** | Compute NDVI, NDWI, EVI, and other indices from band presets. |
| **Reclassify** | Map pixel value ranges onto new values. |
| **Mosaic / merge** | Combine several rasters into one. |
| **Focal statistics** | Compute a moving-window statistic (mean, min, max, …) over a raster. |

**Spectral index** converts every band to reflectance before it computes the index: reflectance = **Reflectance scale** × pixel value + **Reflectance offset**. Leave them at 1 and 0 when the raster already holds reflectance (0–1). Raw products need both:

| Product | Scale | Offset |
| --- | --- | --- |
| Sentinel-2 L1C or L2A, processing baseline 04.00 or later (`N0400` and up in the product name) | 0.0001 | -0.1 |
| Sentinel-2 L1C or L2A, an earlier processing baseline | 0.0001 | 0 |
| Landsat Collection 2 Level-2 surface reflectance | 0.0000275 | -0.2 |

ESA introduced processing baseline 04.00 on 25 January 2022 and has used it for every product since, including its reprocessing of the older archive, so a scene acquired before 2022 can carry the offset too: go by the baseline, not the date.

An offset does not cancel in a ratio, so NDVI and the other normalized differences need it as much as EVI and SAVI do. A pixel whose true reflectance is 0.05 in red and 0.40 in near-infrared has an NDVI of 0.778, but computed from the raw values it comes out as 0.538 for Sentinel-2 at baseline 04.00 and 0.412 for Landsat Collection 2.

With a scale other than 1 or an offset other than 0, a pixel that is 0 in every band the index reads comes out as NoData. That pixel is the fill of a raster saved without a NoData value, and the conversion would otherwise give it a valid index: with an offset, NDVI's 0 / 0 becomes 0. A pixel that really is 0 in every band is masked the same way, while a 0 in only some of the bands is still computed. The rule holds whatever NoData value the raster declares, because a raster can hold 0 as fill while it declares another value.

**3D terrain analysis** (browser only)

| Tool | Description |
| --- | --- |
| **Cut and fill volume** | Compare an existing surface with a reference: a plane at a fixed elevation, or a second surface on the same pixel grid (a design surface or a later survey). An optional boundary polygon (GeoJSON) limits the comparison to cells whose centres fall inside it and crops the output to it. The log reports the cut, fill, and net volume in cubic metres, the cut, fill, and analysed areas in square metres and hectares, and the deepest cut and fill. The output raster is `existing - reference`: positive cells are cut, negative cells are fill. |
| **Building shadows and sun hours** | Extrude building footprints (a GeoJSON polygon layer) by a height attribute, or by a storey count times a storey height, and simulate the sun. **Shadows at a date and time** writes 0 for lit ground, 1 for shaded ground, 2 for a lit roof and 3 for a shaded roof. **Hours of direct sun over the day** and **Clear-sky direct insolation over the day** sample the sun every few minutes from midnight to midnight and write hours of sun, or kWh/m² of direct beam on a horizontal surface, per cell. The log reports the sun's azimuth and elevation, the share of shaded ground, the mean on the ground and on roofs, and the best-lit ground cell. |

Cell areas are ground areas. A projected raster's cell size is converted from its linear unit to metres (from the GeoTIFF's unit key or its CRS definition) and then corrected for the projection's own area distortion, measured through its inverse projection on the WGS84 ellipsoid, so UTM's 0.1%, Web Mercator's growth away from the equator, and any false origin or scale factor are all accounted for. A geographic (degree) raster gets a per-row spherical area. A raster with no usable CRS is taken as metres with a warning; if its cells are under 0.1 units, its extent fits longitude and latitude ranges and its origin is away from (0, 0) (an untagged arc-second or arc-minute DEM), the tool stops instead. Choose **Elevation units** when the heights are in feet. On a real Web Mercator DEM the totals agree with a pyproj geodesic area computation over the same cells to within one part in a million.

The sun position follows the NOAA solar calculator (within about 0.05° of NREL's SPA), so enter the local **Date**, **Local time**, and **UTC offset** of the place (for example -4 for US Eastern daylight time). Ground shadows are exact on flat ground: each building's shadow is its footprint plus every wall swept `height / tan(elevation)` away from the sun, which agrees with a Shapely polygon union of the same shadows to within 0.05% of the shaded area. Roofs check their line to the sun across the height grid, so a tall tower shades the lower roofs behind it. The ground is treated as flat, and the insolation counts only clear-sky direct sun (the Meinel model); diffuse sky light and terrain are not modelled. The output is an EPSG:4326 raster at the requested **Cell size** in metres, extended by the **Ground margin** so shadows have room to fall; a run is capped at four million cells, and a day simulation at 100 million cell-by-sun-position evaluations (use a longer **Time step** or a larger cell size beyond that).

**Change detection** (browser only; the two dates must share a pixel grid)

| Tool | Description |
| --- | --- |
| **Band difference** | Compare one band of two dates: difference, percent change, ratio, or log ratio (dB), optionally thresholded into decrease / no change / increase classes. |
| **NDVI change** | Compute NDVI for both dates from a sensor band preset and map the difference, or classify it into vegetation loss / stable / gain. Each date is converted to reflectance first with its own scale and offset, which take the values listed under **Spectral index** above. Set them for each image's own product, because the dates can differ: in a Sentinel-2 pair where only the after scene is at processing baseline 04.00 or later, raw values move a stable pixel with red 0.05 and NIR 0.40 from NDVI 0.778 to 0.538, which the default threshold of 0.2 classifies as vegetation loss. A scale of 0.0001 for both dates, with an offset of -0.1 for the after date only, keeps it stable. Once a date is converted, a pixel whose NDVI falls outside -1 to 1 (one band converted to below 0) is NoData rather than a change, and so is a pixel that is 0 in both bands. |
| **Transition matrix** | Cross-tabulate two land-cover rasters. The log shows the from/to matrix and the output codes each pixel as `from × 10ⁿ + to`. |

**SAR** (browser only)

| Tool | Description |
| --- | --- |
| **Linear / dB conversion** | Convert backscatter between linear power (or amplitude) and decibels. |
| **Speckle filter** | Lee or refined Lee (edge-aligned 7×7) speckle filtering, driven by the equivalent number of looks. dB input is filtered in linear power. |
| **Dual-pol RGB composite** | Sentinel-1 false colour: red = VV, green = VH, blue = VV/VH, each stretched over a dB range. |
| **Flood mapping (SAR threshold)** | Water where VV falls below a dB threshold. With a pre-event image, separates new flooding from permanent water. |

**Download Global DEM** sits at the top of the same submenu: it downloads a DEM for the current map view or a box drawn on the map from the public AWS Terrain Tiles dataset (no API key needed), and opens in the Whitebox Toolbox dialog rather than the Raster tools dialog. **Georeferencing** sits at the bottom: it pins a non-georeferenced image to the map with ground control points using a least-squares affine fit, reporting per-GCP and RMS residuals.

See the [Terrain Analysis tutorial](../tutorials/terrain-analysis.md).

### Conversion

**Processing → GeoLibre Toolbox → Conversion** writes data to cloud-native formats:

| Tool | Description |
| --- | --- |
| **Vector to Vector** | Convert between any formats DuckDB's spatial extension supports; input and output formats are detected from the file extensions. The desktop app (sidecar) writes any GDAL format (FlatGeobuf, GeoPackage, Shapefile, KML, GML, SQLite, …); the browser writes GeoJSON, CSV, GeoParquet, GeoPackage, FlatGeobuf, and Shapefile. |
| **Vector to GeoParquet** | Hilbert-sorted, compressed GeoParquet. |
| **Vector to FlatGeobuf** | Hilbert-sorted, cloud-optimized, spatially indexed vector. |
| **Vector to Shapefile** | Hilbert-sorted, zipped ESRI Shapefile (field names truncated to 10 characters). |
| **Vector to GeoPackage** | Hilbert-sorted GeoPackage for sharing with QGIS/ArcGIS. |
| **CSV to GeoParquet** | Convert a CSV with coordinates to GeoParquet. |
| **Vector to PMTiles** | Build a vector tile archive. |
| **Raster to PMTiles** | Render one raster band through a colormap into a PMTiles archive of Web Mercator PNG tiles. |
| **Raster to COG** | Write a Cloud-Optimized GeoTIFF. |

Every one of these has a client-side engine, so all of them work in the browser and on the Mac App Store build. On desktop they run on the Python sidecar instead, which reads and writes native file paths and, for Vector to Vector, can write any format GDAL supports rather than the browser's shorter list. Raster to PMTiles is the exception: it has no sidecar endpoint at all and always runs in WebAssembly. The dialog names the engine it is about to use in its status line.

The sidecar can also confine conversion inputs and outputs to an allowlist of directories, set through `GEOLIBRE_CONVERSION_ROOTS`. It is unset on the desktop app, where the paths are your own filesystem and there is nothing to confine. The Docker image sets it, because there the sidecar is reachable same-origin through the nginx proxy and must not be able to read or overwrite arbitrary container paths. See [Self-Hosting](../self-hosting.md).

!!! note "Not the same as `Processing → Conversion`"
    The bare **Conversion** submenu higher up the menu is the Whitebox toolbox's conversion *category* (format and raster/vector conversion tools from the WASM catalog). The dialogs in this table live under **GeoLibre Toolbox → Conversion**. See [Two toolboxes in one menu](#two-toolboxes-in-one-menu).

### Network

**Processing → GeoLibre Toolbox → Network** runs routing analysis against a [Valhalla](https://valhalla.github.io/valhalla/) server (the public FOSSGIS instance by default, so the coordinates you submit leave your device; self-hosted deployments can point at their own, see [Self-Hosting](../self-hosting.md)).

| Tool | Description |
| --- | --- |
| **Isochrone / service area** | Polygons reachable within given travel times from one or more origins. |
| **OD cost matrix** | Travel time and distance for every origin-destination pair between two point layers. |
| **Sequential route (directions)** | Route through a set of stops in order, with turn-by-turn directions. |

Coincident stops or incident/facility matches are recorded as point features
with zero cost, preserving the match without a degenerate route line.

Local network runs (graph construction, point placement, and the searches)
execute on the processing worker, so the map stays responsive, and Cancel
terminates the worker without adding a result. Where Web Workers are
unavailable they run on the main thread instead. Graph construction accepts at
most 250,000 vertices. Endpoint-to-node and endpoint-to-segment snapping share a 50-million
budget for index visits and candidate checks. Reduce the snap tolerance or
extract a smaller network if it is exceeded. Point placement also caps index
storage, cell visits, overflow candidates, and fallback scans at 50 million
visits per run. Seam-adjacent queries and networks wider than 180 degrees
currently use a full edge scan for correct wrapped placement, so they can reach
this work limit with fewer points. Use a smaller local extract for those runs.
It has a separate 50-million edge/point comparison budget,
including far or antimeridian selections that use a full edge scan.

Network searches also share a 50-million adjacency-visit allowance across all
legs, incidents, or service-area groups in one run. Visits count even when an
edge is already settled or its turn is prohibited, bounding high-degree hubs
under turn-aware searches. Exceeding the allowance stops the run with an error;
use a smaller network or selection. The existing state/allocation preflights
remain in place to bound memory separately.

Service-area polygon buffering accepts at most 1,000 reachable line pieces per
area and 5,000 per run. An excessive selection returns an error; rerun with
polygons disabled for line-only output. Input points farther than 1 km or ten
times the endpoint snap tolerance (whichever is larger) produce a warning;
snap-distance attributes remain in the
result.

Local multi-stop and closest-facility runs are limited to 50 million node-search
entries, counted after snapping. With turn rules each search tracks every
direction of every edge rather than every node, about twice the edge count, so
the same limit admits fewer stops or incidents. This bounds repeated graph-state
allocations; use fewer stops/incidents or a smaller network extract for larger
selections.

The same menu also routes over **your own line layer**, entirely in the browser and with no server: trails, pipes, rivers, a road extract, or any other line network. The tool builds a graph from the lines (lines that share a vertex are connected, and line ends within the snap tolerance of another line are joined to it; lines that only cross stay apart, like a bridge over a road). Each edge costs its length in metres, a cost field (the cost of traversing the whole feature, spread over it by length), or the travel time in minutes from a speed field in km/h. An optional one-way field accepts the OSM (`yes`, `-1`, `no`) and Esri (`FT`, `TF`, `B`, `N`) conventions. Points are attached at the closest spot on the nearest line, and each result records how far it was moved (`*_snap_m`).

| Tool | Description |
| --- | --- |
| **Shortest path (local network)** | Route through stops in order (or sorted by a field) with A\* or Dijkstra. Each leg records its cost and length. |
| **Closest facility (local network)** | For each incident, the k nearest facilities by network cost, with an optional cost limit and travel direction, drawn as ranked routes. |
| **Service area (local network)** | The parts of the network reachable from facilities within each cost break, clipped partway along edges, as lines and optionally as polygons buffered by a trim width. Facilities can share one area per break or get their own. |

Set **Turn rules** to *Turn restrictions and costs* to make turns matter. All three local tools accept the same rules, and with turn rules left at *None* routes are exactly as before.

- **Turn table**: any layer with one row per turn (its geometry is ignored). The *from-line* and *to-line* fields name network lines by the value of the *network line id field*, such as OSM way ids. A row applies wherever the two lines meet, so give each line its own id. Without a *turn cost field* every row prohibits its turn; with one, a number adds that cost and a blank, negative, or non-numeric value prohibits the turn. When rows repeat a pair, the larger cost wins. The log reports matched, prohibited, and unmatched rows.
- **Left and right turn costs** are added at junctions where three or more edges meet, when the route bends by more than 30 degrees. Bends along a single road are free.
- **U-turns** (reversing along the edge just traveled) can be allowed anywhere, only at junctions and dead ends, only at dead ends, or never, with an optional cost each. Each leg of a route starts fresh at its stop, so a route can still reverse direction at a stop.

Turn costs are in the edge cost unit (metres, cost-field units, or minutes), are included in each result's `cost`, and count toward service-area breaks.

### Spatial Statistics

**Processing → GeoLibre Toolbox → Spatial Statistics** runs pattern analysis on a point or polygon layer and adds the result to the map.

| Tool | Description |
| --- | --- |
| **Global Moran's I** | A single measure of whether a numeric attribute is clustered, dispersed, or random across the layer. |
| **Local Moran's I (LISA)** | Per-feature clustering: high-high, low-low, and spatial outliers. |
| **Getis-Ord Gi\* hotspots** | Per-feature hot and cold spots with significance levels. |
| **Average nearest neighbor** | Whether a point pattern is more clustered or dispersed than random. |
| **Kernel density (heatmap)** | A continuous density surface from a point layer. |
| **Emerging Hot Spot (space-time cube)** | Hot-spot trends over time from a space-time cube. |
| **Composite score (suitability index)** | Normalize, weight, and combine several numeric fields into one index (0-100 by default, or 0-1), styled on the map by the score. |
| **Ordinary least squares (OLS)** | Global linear regression of a field on comma-separated explanatory fields: coefficients with standard errors, t and p values, R², F, AIC and AICc in the log, and fitted values and (standardized) residuals on each feature. |
| **Geographically weighted regression (GWR)** | Local regression with a bisquare or Gaussian kernel and an adaptive (nearest neighbors) or fixed (metres) bandwidth. Leave the bandwidth at 0 to choose it by AICc golden-section search. Each feature gets its local coefficients, t values, fitted value, residuals, and local R². |
| **DBSCAN clustering** | Density clusters from a search distance in metres and a minimum point count; each feature gets a cluster id (-1 for noise) and whether it is a core, border, or noise point. |
| **HDBSCAN clustering** | Hierarchical density clusters that adapt to varying density. Set the minimum cluster size and optionally minimum samples (defaults to the cluster size); each feature gets a cluster id and a membership probability. |
| **Kriging variogram and cross-validation** | The empirical semivariogram of a point field, a spherical, exponential, Gaussian or linear model fitted as the Interpolation (IDW / Kriging) raster tool fits it, and leave-one-out cross-validation of ordinary kriging (mean error, RMSE, RMSSE) per model, with per-point predictions and standardized errors. |

Generated model fields keep their documented names. If one matches a source
attribute, the original value is preserved under a unique `_source` suffix.

Distances in these tools are great-circle metres. The OLS and GWR output
matches GWR4 on its Georgia example data, and the clustering matches
scikit-learn's `DBSCAN` and `HDBSCAN` (its defaults: excess-of-mass selection,
no single root cluster). GWR handles up to 1,500 features, HDBSCAN 5,000, and
the kriging cross-validation 300 distinct locations. Dense kriging inversion
scales cubically with the number of samples; reduce the sample size for faster
runs. Cancel terminates the processing worker without waiting for a model fit. DBSCAN accepts at most
200,000 features and stops after 20 million candidate comparisons across its
core-point and expansion passes. Dense data can reach this work limit below the
feature cap; reduce the search radius or process a smaller area.


The **Composite score** builder is the suitability and index workflow: pick two
or more numeric fields, give each a normalization (min-max, z-score, rank, or
quantile), a relative weight, and the end of its range that scores well, then
combine them with a weighted arithmetic mean, or a geometric mean when a strong
field should not be able to compensate for a weak one. The weights are shown as
the share of the total each field carries, so their effect is legible while
editing.

Two choices decide what the map means, so the dialog asks rather than assumes:

- **Features missing a value** either drop out of the result or have their
  weights renormalized over the fields they do have. There is no default; both
  produce plausible maps, and only one of them is the index you meant.
- **Keep normalized components** writes each field's normalized value as its own
  column, so a score can be audited instead of taken on trust.

**Score range** writes the index on 0 to 100 by default; switch it to 0 to 1
when the score feeds another calculation rather than a legend. **Score field
name** decides the column it lands in, and the normalized components, when kept,
are written on the same scale beside it.

Rank and quantile normalization share ranks across ties (the mid-rank
convention), so equal inputs always score equally. The result lands as a new
layer already styled by the graduated renderer on the score.

### DGGS

**Processing → GeoLibre Toolbox → DGGS** works with discrete global grid systems (H3, S2, A5, DGGRID, DGGAL).

| Tool | Description |
| --- | --- |
| **DGGS Generator** | Fill an area with DGGS cells, from a layer's geometry or extent, the map view, or a manual bounding box. |
| **DGGS Binning** | Aggregate a point layer into DGGS cells (count, or sum/mean/min/max of a numeric field). |
| **DGGS Compact** | Compact DGGS polygon cells, or expand them to a uniform resolution. |

### Geocode Addresses and Batch tools

Two more entries sit below the separator in the GeoLibre Toolbox submenu:

- **Geocode Addresses** turns a table of addresses into a point layer.
- **Batch tools** runs one tool across many input layers (*Batch*), or chains tools so each step's output feeds the next and saves the chain with the project (*Models*). Both modes draw on the Vector tools above and run on the client engine. For a graphical way to build the same kind of chain, see [Model Builder](#model-builder).

### AI Segmentation, Object Detection, Segment Everything

- **AI Segmentation** turns imagery into vector features with [segment-geospatial](https://github.com/opengeos/segment-geospatial) (SamGeo) and Meta's SAM 3 model: choose a GeoTIFF, type a text prompt (*"trees"*, *"buildings"*) or run automatic segmentation, and the resulting polygons are added as a new layer. It runs the model in a separate `samgeo-api` server (a GPU is recommended) that the sidecar proxies. See the dedicated [AI Segmentation](segmentation.md) page for setup and usage.
- **Object Detection** and **Segment Everything** run client-side in the browser on `onnxruntime-web`, so they need no sidecar and stay available on the web build and on mobile.

## Whitebox Toolbox

**Processing → Whitebox Toolbox** opens the geoprocessing toolbox: **1,000+ tools** covering vector, raster, remote sensing, hydrology, terrain, LiDAR, conversion, network, and projection analysis.

![The Whitebox toolbox running locally with WebAssembly, listing the full catalog of 1,000+ tools with the Regularize Building Footprints tool selected](https://assets.geolibre.app/images/whitebox.webp)

The tools come from the [Whitebox Next Gen](https://github.com/opengeos/Whitebox-Next-Gen-ArcGIS) suite together with GeoLibre's own WASM tools from [geolibre-rust](https://github.com/opengeos/geolibre-rust), which the dialog mixes into the same catalog (use the **source** dropdown to filter to one or the other). The category and subcategory names, and the tool names themselves, come straight from the tool manifests and are generated automatically, so they follow upstream naming rather than GeoLibre's.

### Where the tools run

They run **in the browser**, through a WebAssembly runtime with raster and vector I/O — no Python sidecar, no server, and no data leaving your machine. That means the full toolbox is available on GeoLibre Web and on Android and iOS, not just the desktop app.

The **Run locally (WASM)** checkbox controls the engine:

- **Checked** runs the tool in WebAssembly on the layer or file you pick. This is the default in the browser build, where no sidecar can be started. The Mac App Store build has no sidecar to switch to at all, so the checkbox does not appear there — WebAssembly is the only runtime.
- **Unchecked** sends the job to the Python sidecar instead. This is the default on desktop, where the sidecar is available. The sidecar can read native file paths that the in-browser runner cannot fetch, and is the better choice for batch runs across a directory of files on disk.

Either way the tool list is the same; only the executing engine changes.

### Finding and running a tool

- **Search** by name at the top of the tool list, or narrow with the **category** and **source** dropdowns.
- **Browse by category** without opening the dialog at all: the Processing menu has a submenu per category (Conversion, Hydrology, LiDAR, Network, Projection, Raster, Remote Sensing, Terrain, Vector) with nested subcategory submenus, including the `GeoLibre (WASM)` subheading for GeoLibre's own tools. Picking a tool opens the dialog with it preselected. The catalog is bundled offline, so the menu works with no network.
- **Fill in the form** — the dialog builds it from the tool's own parameter manifest, with a file picker for path inputs and an output-format dropdown for vector outputs. Parameters that are ground distances get a metric unit picker.
- **Run**, and the output is added to the map. Raster outputs are Cloud Optimized GeoTIFFs. A LiDAR output from the in-browser (WASM) engine, such as a classified point cloud, is added to the map as a point cloud layer (converted to COPC first when needed), and is downloaded as a file only if that fails. A LiDAR layer's **Export** menu saves it as LAS, LAZ, or COPC.

![The Whitebox Toolbox dialog, with the tool search on the left and the selected tool's generated form on the right](https://assets.geolibre.app/images/geolibre-whitebox-toolbox.webp)

!!! tip "Share a link to a tool"
    **Copy link** builds a URL with a `?tool=` parameter that reopens the app with that tool preselected and its form pre-filled — handy for documentation, teaching, and bug reports.

Every run is recorded in **Processing → History**, newest first, with the tool, the engine it ran on, how long it took, and the layers in and out. Each entry offers **Re-run**, **Edit & re-run** (reopens the tool with the same parameters), **Copy JSON**, and **Copy Python**. Both toolboxes write to the same history, and so do the [quick analyses](map-controls.md#right-click-quick-actions).

![Processing History, listing past runs with their engine, duration, input and output layers, and re-run actions](https://assets.geolibre.app/images/geolibre-processing-history.webp)

## Model Builder

**Processing → Model Builder** opens an ArcGIS-style canvas for building a processing workflow as a graph instead of running one tool at a time.

![The Model Builder canvas, with the tool palette on the left, the graph in the middle, and the selected node's settings on the right](https://assets.geolibre.app/images/geolibre-model-builder.webp)

- **Drag a tool from the palette** onto the canvas to add it as a node, then wire one node's output into the next node's input. **+ Input** and **+ Output** add the model's own entry and exit points, so the same graph can be re-run against different layers.
- The palette draws on the client-side [GeoLibre Toolbox](#geolibre-toolbox) vector tools plus the open [Whitebox](#whitebox-toolbox) catalog, so a raster chain such as fill depressions → flow accumulation → extract streams is a valid model.
- The canvas checks the graph as you build it (missing inputs, unconnected ports, mismatched data types, loops), and **Run** executes the chain as one job, with progress in the message log at the bottom.
- **Save** stores the model with the project, **Import** / **Export** move it between projects as a file, and **Copy Python script** puts the equivalent [`geolibre` Python](../python.md) code on the clipboard.

See [Model Builder](model-builder.md) for the full guide, including node types, validation messages, how runs execute, the model file format, and Python export. The [AI Assistant](ai-assistant.md) can also author a model from a plain-language description and open it here for review before you run it.

## Object-Based Analysis

**Processing → Object-Based Analysis** opens a workbench in the right sidebar for object-based image analysis (OBIA). It segments a raster layer into image objects, adds them to the map as one polygon per object, and measures their spectral, shape, texture and neighborhood features, ready to label and classify. It runs entirely in the browser on the WASM engine, so it needs no sidecar. See [Object-Based Analysis](obia.md) for the full guide.

## Dashboard

**Processing → Dashboard** opens a panel of chart widgets below the map that summarize the layers in the project. Unlike the [attribute table's Charts dialog](attribute-table.md#charts), dashboard widgets are saved with the project and cross-filter each other.

![The Dashboard panel with pie, histogram, indicator, and bar widgets bound to a vector layer](https://assets.geolibre.app/images/geolibre-dashboard.webp)

**Add widget** asks for a layer, a widget type, and the fields to plot:

| Widget | What it shows |
| --- | --- |
| **Histogram** | The distribution of one numeric field, with a configurable bin count. |
| **Scatter** | Two numeric fields against each other. |
| **Bar** / **Line** | An aggregate per category or per ordered value. |
| **Box plot** | The spread of a numeric field, optionally grouped. |
| **Pie** | The share of each category. |
| **Indicator** | A single big number — count, sum, mean, min, max, or median — with an optional prefix and suffix. |
| **Selector** | A categorical field rendered as chips that cross-filter every other widget bound to the same layer, in single- or multi-select mode. |
| **List** | A field's values as a scrollable list, for reading records rather than aggregating them. |

Each widget carries a title and a color, and the **Columns** control sets how many sit side by side. A selector never filters itself, so a choice can always be changed or cleared, and selections start empty each time the dashboard opens — they are a way of looking at the data rather than a property of it.

Any vector or DuckDB query layer can be charted; the panel says so when the project holds none yet.

## Jupyter Notebook

**Processing → Jupyter Notebook** docks a notebook beside the map: [JupyterLite](https://jupyterlite.readthedocs.io) on a Pyodide kernel in the web build, and a real JupyterLab server on the desktop app, which gives you full CPython with geopandas, rasterio, and GDAL. Either way a `geolibre` client is preloaded, so a cell can drive the live map next to it. See [Notebook Panel](../notebook.md).

## Planetary Computer and Earth Engine

The Processing menu also opens the **Planetary Computer** and **Earth Engine** panels for browsing and loading cloud datasets. See [Data Integrations](data-integrations.md).

## The Python sidecar

The raster tools, the sidecar conversion tools, and the optional GeoPandas vector engine use a local FastAPI sidecar that the desktop app starts on demand. The Whitebox Toolbox can *optionally* use it too, but does not need it — it runs in WebAssembly by default. The vector tools' client engine and the browser-based conversions need no sidecar either. See [Getting Started](../getting-started.md#optional-python-sidecar) for setup and [Reference → Architecture](../architecture.md#python-sidecar) for how it works.

!!! note "Browser vs desktop"
    The [Whitebox Toolbox](#whitebox-toolbox), the client-side vector tools, every [Conversion](#conversion) tool, and every [raster tool](#raster) can run in the browser. Vector to Vector's full any-format output requires the desktop app and the Python sidecar.
