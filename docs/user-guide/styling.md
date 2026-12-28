# Styling Layers

The **Style panel** on the right edits the appearance of the layer selected in the [Layers panel](layers.md). Vector and raster layers each get their own set of controls.

![The Style panel with a categorized style: an attribute, a colormap, and one colour per category](https://assets.geolibre.app/images/geolibre-style-panel.webp)

## Vector styling

For vector layers the Style panel covers fill, stroke, points, labels, and 3D extrusion:

- **Fill**: fill color and fill opacity for polygons.
- **Stroke**: line color and width for lines and polygon outlines, and a **Stroke opacity** that fades the lines, outlines and point outlines without fading the fill. Lines and polygon outlines also take a **Line style** (solid, dashed, dotted, dash-dot, long dash, or a **Custom** pattern of dash and gap lengths in multiples of the stroke width, such as `4 2 1 2`) and a **Line blur** in pixels for soft edges; a wide blurred line under a thin one makes a soft halo. Layers added through **Add data → Vector layer** draw their lines through the vector control, which does not take these three settings yet. In an exported story map, polygon outlines are drawn as a thin line in the stroke color, faded by the stroke opacity when the stroke color is a single color, but without the dash or blur; lines keep all three. A layer whose features carry their own simplestyle colors draws its polygon outlines with the line only, without the fill's thin edge line under it.
- **Points**: circle radius for point layers, or **Use marker icon** to draw a marker instead: a built-in shape (circle, square, triangle, diamond, star, cross, or pin) with a color and size, or a **Custom image**. **Upload image…** accepts SVG, PNG, JPEG, or GIF; raster images draw as they are, so the marker color and per-class colors apply only to SVG markers.
- **Labels**: text color, size, halo color, and halo width.
- **3D extrusion**: turn polygons into extruded blocks, with a height field, height scale, base height, and color. Advanced expressions are available for height, base, and color.
    - **Stacking floors**: pick a **Base property** (such as `level`) and a **Base scale** (meters per floor) so each feature starts at *base height + property × scale*. One layer of floor plans then draws as a stacked building. Set a **Floor height** (such as 3 m) to give every feature that thickness on top of its base. With a floor height of 0 the height field is the roof's altitude instead, so it must be above the base. A negative base (a basement level) is clamped to the ground, as on the 2D map. To look at one floor at a time, link the layer to the [floor picker](#floor-picker).

You can also set a per-style minimum and maximum zoom so a style only applies within a zoom range.

### Point renderer (heatmap and clustering)

For point-only GeoJSON layers — whether dropped on the map, produced by a tool, or loaded through **Add Vector Layer** in the geojson render mode — the Style panel adds a **Point renderer** control:

| Renderer | Description |
| --- | --- |
| **Single symbol** | One circle per point (the default). |
| **Heatmap** | A density surface colored from cold to hot. Adjust **Heatmap radius** (the kernel size in pixels) and **Heatmap intensity**. |
| **Clustered** | Group nearby points into bubbles labeled with the count; zooming in splits them apart. Adjust the **Cluster radius** (in pixels) and the **Cluster max zoom** above which points stop clustering. Individual (unclustered) points keep the layer's circle style. |

The renderer choice is saved with the project.

### Style type (data-driven styling)

The **Style type** control chooses how feature values map to color:

| Style type | Description |
| --- | --- |
| **Single symbology** | One uniform style for every feature. |
| **Graduated** | Classify a numeric attribute into classes and colour them from a ramp. |
| **Categorized** | Give each of an attribute's distinct values its own colour. |
| **Rule-based** | Build a list of rules, each with its own filter, symbol properties, and optional scale-dependent visibility. |
| **Advanced expression** | Drive styling with a custom MapLibre expression for full control. |

Graduated and categorized styles share four more controls, and then list the generated stops so you can fine-tune an individual colour before applying:

- **Attribute** — the field the style reads.
- **Classes** — 2 to 12 classes for a graduated style; 1 to 12 for a categorized one, plus an **All (n)** option that gives every distinct value its own colour.
- **Scheme** — how the stops are chosen. Graduated offers **Equal interval**, **Quantile**, **Natural breaks**, **Standard deviation**, **Geometric interval**, and **Manual**; categorized offers **Most frequent**, **Alphabetical**, and **First values**.
- **Colormap** — the named colour ramp the classes are drawn from.

Nothing reaches the map until you click **Apply style type**, so you can adjust the classification and watch the stop list update first.

The graduated schemes differ in where they put the class breaks:

- **Standard deviation** centres classes one standard deviation wide on the mean, so it shows how far each feature is from average. An even class count puts a break on the mean; an odd count gives a middle class that straddles it. Breaks that would fall outside the data's range are dropped, so you can get fewer classes than you asked for. A diverging colormap suits it.
- **Geometric interval** grows the breaks by a constant ratio from the smallest positive value to the maximum, which suits skewed data spanning orders of magnitude (population, income, concentrations). Zero and negative values fall into the first class; if no value is positive, it classifies by equal interval instead.
- **Manual** is set for you as soon as you edit a class value, add a class, or remove one, so the method shown never claims to have produced breaks you typed. Choose it yourself to keep the current breaks while you edit them. Changing the class count, colormap, or attribute regenerates the breaks by equal interval.

The map legend names the method under a graduated layer's field, for example "Quantile, 5 classes", so a reader of an exported or shared map can tell how the classes were built. A project saved before the **Manual** scheme existed keeps the method it was classified with even if its breaks were edited by hand afterwards; reapply the classification, or pick **Manual**, to correct the caption.

### Diagram symbology

Below the renderer controls, a **Diagram** control draws a small chart on each feature instead of (or as well as) a plain symbol: **Pie chart**, **Donut chart**, **Bar chart**, or **Stacked bar chart**, built from the numeric fields you pick. Set it to **None** to turn diagrams off. It is the usual way to show a composition — vote share, land-cover mix, age structure — per polygon or per point.

### Arrows sized by a value

Under **Geometry generator**, set **Derived geometry** to **Arrows by value** to draw one arrow per feature, starting at its center: the larger the value, the longer the arrow, in one color for positive values and another for negative ones. It suits a change since the last count, a swing between two votes, or wind, which the [Dynamical](web-services.md#dynamical) plugin adds this way from weather forecasts.

- **Value field** is the number the arrows show. A feature gets no arrow if its value is missing, not a number, or too close to zero to show (less than 1/64 of the value that gets the longest arrow).
- **Longest at value** and **Longest (px)** set the scale: the value that gets the longest arrow, and how long that arrow is on screen. Choosing a value field fills in the first from the data. Lengths grow in proportion from zero, so an arrow half as long stands for half the value. A value past the scale gets the longest arrow, and the legend then puts "≥" or "≤" in front of that arrow's value.
- **Direction** is **Right if positive, left if negative**, **Up if positive, down if negative**, or **From a bearing field**, which turns each arrow by a column of degrees clockwise from north. A negative value then points the other way, and a feature without a bearing gets no arrow. Tick **Bearings say where it comes from, as for wind** when 270 means a wind from the west, which blows to the east.

Arrows keep their size on screen as you zoom, though a tilted map draws distant ones smaller. On MapLibre and Mapbox, arrows with a bearing lie on the ground, so they also look shorter on a tilted map and toward the edge of the globe. On ArcGIS, picture markers cap arrow length at 99 pixels while keeping lengths proportional, and the legends match that cap. The legends show the longest arrow and one half as long, at the length they have on a flat map, or smaller where they would not fit: the on-map legend panel shrinks arrows longer than 48 pixels.

Like the other derived geometries, arrows need a layer of up to 50,000 features whose data is loaded into GeoLibre. They are not drawn on the Cesium globe or in the lightweight HTML, story-map and style-file exports. On MapLibre and Mapbox they are not drawn either while the layer is shown in 3D (as an extrusion or by its Z values), or while some of its features are hidden by a filter, the Time Slider, or a rule-based style. The legends leave them out in those cases, even on ArcGIS, which goes on drawing them for a filtered layer.

### Quick filters

Below the renderer and label controls, the **Quick filters** section narrows what
the layer draws without writing an expression. Pick a field from **Add a
filter...** and GeoLibre reads the data to decide which control it deserves:

- a **Values** list of checkboxes with a count beside each value (with a search
  box once there are more than a handful),
- a **Range** slider plus typed minimum and maximum for a numeric field,
- a **Dates** from/to pair for a timestamp field, with both days included in full,
- a **Text** match — *contains*, *starts with*, or *is exactly* — which ignores case.

The **Filter type** dropdown beside a field switches between the controls it
supports, so a numeric code column that opens as a range can be answered with
checkboxes instead. Several filters on one layer narrow it together, and they
combine with a Time Slider window, an embed `setFilter`, and rule-based
symbology rather than replacing them.

A quick filter hides features; it does not select them. **Select by Expression**
can either build a live selection or apply a persistent expression filter to the
layer. The latter provides definition-query behavior without creating a copy of
the matching features. A saved filter keeps the expression itself live but not
the builder's `@` variables: `@map_zoom`, `@map_scale`, `@feature_count`,
`@project_name`, and `@layer_name` are replaced by their values when you click
**Filter layer**. Write `["zoom"]` rather than `@map_zoom` when the filter
should keep responding to the camera.

A layer with an active filter shows a funnel icon on its row in the Layers
panel, so a filtered layer is never mistaken for missing data, and its **Layer
actions -> Clear filters** empties every control at once while keeping the
controls themselves. Clearing the last checkbox in a Values list is the same as
clearing that filter: it shows every value, not none. **Remove all** at the top of
the section deletes the controls outright.

Filters are saved with the project, so a shared map opens with the same view of
the data. Quick Filter controls also appear in the read-only viewer chrome
(`?layout=viewer`), so the person you shared it with can adjust those controls
even though the authoring panels are hidden. A persistent expression filter has
no control to offer there, but the layer still carries the funnel icon, so a
viewer can see that features are being held back rather than missing.

Tile-backed layers (vector tiles, PMTiles, MBTiles) carry no local features, so
their value lists are read from the tiles currently loaded and grow as you pan
and zoom; the section says so under the controls.

One limit is worth knowing, and it now cuts two ways. MapLibre builds clusters
at the source, before the renderer evaluates any filter. A persistent expression
filter and Quick Filters are applied to a clustered layer's source data first,
so its bubbles and counts do follow them. A Time Slider window, a rule-based
filter, and an embed `setFilter` stay per-feature render filters, so while
clustering is on the bubbles and their counts still describe data those have not
narrowed. Switch the point renderer back to **Single symbol** to see the
filtered features drawn individually, one circle each, with no cluster counts to
misread.

### Small multiples

**View → Split view → Small multiples...** splits a layer into small maps, one for
each value of a field: one per land-use class, or one per year. The main map keeps
every feature, and all of them share the layer's colors and move together, so
values that hide one another on a single map can be compared side by side.

Pick the layer and the field. If the layer is colored by categories, that field is
already chosen. Each value is listed with its number of features, and up to 12 of
them get a map beside the main one. A field with more starts with its latest dates
or years, or else its most common values, and you can choose others. Dates are
grouped by year, or by month or day when they all fall in one year or month. Other
fields can have up to 200 different values. Set **Split by** to **Values** for one
map per exact date, or when long code numbers were taken for dates. For a layer
of vector tiles, the values and their counts come from the tiles loaded so far, so
zoom or pan to the whole area first if one is missing.

Each map is titled with the value it shows; type over the title to change it. The
maps are ordinary [split view](rendering-engines.md#mix-engines-in-split-panes)
panes and are saved with the project. A map's **Layers** button names its filter
and can remove it, and the filter comes on top of the layer's own quick filters.
Open the dialog again to change which values are shown, or choose **Split view →
Single map** to go back. The maps zoom out as they get smaller, and in again on the
way back, so that they keep showing the same area. Print layouts and the lightweight
HTML export show the main map only.

### Floor picker

Indoor data (rooms, corridors, doors) usually carries the floor each feature is
on. The **Floor picker** section of the Style panel links a layer to an on-map
floor picker: choose the **Floor field** that holds the floor, such as `level`
or `ordinal`, and a **Floor** control appears in the top-right corner of the
map with one button per floor, highest first.

- Click a floor to draw only that floor. **All** draws every floor again. With
  the picker focused, the up and down arrow keys step one floor at a time. A
  tall building's list scrolls and keeps the chosen floor in view. Drag the
  grip under the list to make it taller or shorter (or focus the grip and use
  the arrow keys, Home and End); double-click it to go back to the default
  height. The height is remembered in this browser, not saved in the project.
- With **All** chosen, click a room (any feature of a linked layer) to go to its
  floor: the picker switches to that floor and the map centres on the room.
  Labels follow the floor, so each floor shows only its own room names.
- **+ below** keeps the floors under the chosen one as well, the cutaway view of
  a building with the upper storeys lifted off. Combined with a stacked
  extrusion (see **Stacking floors** above) it shows the building up to the
  floor you are looking at.

The field may hold numbers, or text as in OpenStreetMap's `level` tag,
including features that span several floors (`0;1`) or a range (`-1-2`): a room
spanning floors 0 and 1 is drawn on both. Text floors such as `G` or `B1` are
listed after the numbered ones and match only themselves.

Link several layers of the same building (rooms, doors, points of interest) and
the picker lists the floors of all of them and moves them together; a layer
linked later joins on the floor in view. Set the field back to **Off** to unlink
a layer. The choice is saved with the project, works with every renderer
(MapLibre, Mapbox, Cesium and ArcGIS), and narrows the layer together with its
Quick filters, expression filter, and a Time Slider window. The picker reads the
floors from the layer's own features, so it is offered for layers whose features
are loaded into GeoLibre (GeoJSON, GeoPackage, Shapefile and similar), not
tile-backed ones. Add Data → Vector Layer → **Load sample data** → *Berlin
Hauptbahnhof indoor (OSM)* is a ready-made example with three floors.

### Style interchange and URL styles

The selected vector layer's **Layer actions → Styles** submenu imports and exports GeoLibre URL style JSON, Mapbox/MapLibre style JSON, OGC SLD, and QGIS QML, and imports the single symbol, unique value and graduated colour symbology of an ArcGIS Pro layer file (`.lyrx`). A GeoLibre URL style is a compact MapLibre style whose feature data is supplied separately through the `data` URL parameter. Use **Export GeoLibre URL style** when you want to publish the current symbology beside hosted GeoJSON or a ZIP of GeoJSON files; import it when you want to apply that symbology to a layer already open in GeoLibre.

GeoLibre URL styles preserve built-in polygon fill patterns and their colors, plus custom SVG fill patterns. Inline SVG markup and SVG data URLs are stored in the style file; HTTP(S) SVG URLs remain external references and must still be reachable when loading the style. Each fill render layer carries a versioned `geolibre:fill-pattern` entry in its `metadata`, so patterns stay associated with the correct source when combining styles for a multi-file ZIP. GeoLibre restores this extension through both URL loading and style import. Other MapLibre/Mapbox clients ignore the extension and use the flat fill. Custom point markers still require generated sprites and are not preserved by this export.

See [Managing Layers](layers.md#importing-and-exporting-styles) for the menu workflow and [Embedding & Sharing](embedding.md#open-remote-data) for the JSON conventions.

To restyle many layers at once, **Project → Export → Export Layer Styles...** writes every layer's style to one file keyed by layer name, and **Project → Import → Import Layer Styles...** applies it to the layers whose names match. See [Projects](projects.md#layer-styles).

!!! tip "Choropleth maps"
    To make a choropleth, select **Graduated**, pick a numeric attribute, choose a colormap, and click **Apply style type**. See the [Your First Map tutorial](../tutorials/first-map.md).

### Popups and hover tooltips

Further down the Style panel, the **Popup** section designs what a viewer sees when they interact with a feature, rather than the raw column dump the Identify popup shows by default. It matters most for a map you share: a `layout=viewer` embed, a shared project, or a story-map chapter, where the recipient clicks a feature and would otherwise get join artifacts, editor-tracking columns, and internal ids alongside the fields you meant them to read.

- **Show popup on click (Identify)** and **Show tooltip on hover** are independent switches. The click popup is on by default; the hover tooltip is off.
- **Title field** leads the popup with the feature's own name rather than the layer's. **Title expression** does the same from an expression, and wins over the field.
- **Body expression** replaces the whole popup body — the field rows and the feature id row with them — with a sentence built from the feature's properties, for authors who want prose rather than a table. Both boxes open the same expression builder that backs [data-driven styling](#style-type-data-driven-styling), labels, and filters.
- **Fields** chooses which attributes appear and in what order. Add a field from the picker, drag its handle (or use the arrow buttons) to reorder, and give it a **Label** to show instead of the raw column name. Leave the list empty — or remove every field you added — to keep the default: every visible field, in the data's own order.
- **Value type** formats the value: **Number** (decimals, thousands separator), **Date** (date, date and time, time, ISO 8601, or year), **Link**, **Image**, or plain **Text**. For **Text**, **Number** and **Date** fields, **Prefix** and **Suffix** wrap the result, which is where a currency symbol or a unit goes.
- **Rank in layer**, on a **Number** field, adds where the feature stands among the layer's features under the value in the click popup, such as "12th highest of 67", with a thin bar showing how large the value is among them. Choose **Highest is 1st** for a value where more comes first (population, sales) or **Lowest is 1st** where less does (response time, price). Features that share a value share a place ("3rd highest of 67, tied with 1 other"), and a feature with no number in the field is left out. The rank counts every feature of the layer, including ones a filter currently hides, and is worked out when the popup opens, so it follows edits to the data. It needs the layer's features, so the lightweight HTML and story-map exports, which carry each popup as finished text, show the value without its rank. A layer that loads only the features in view, such as an ArcGIS feature layer, has no **Rank in layer** control: the features it holds change as the map moves.
- **In hover tooltip** puts a field in the tooltip's short subset. Keep it to one or two fields: the tip follows the pointer, so it is a glance, not a table. Image fields are skipped there and stay in the click popup, where there is room to show the picture.

Layers loaded through **Add Vector Layer** are designed here too, once the panel has handed them over to GeoLibre, which it does for every layer it loads in GeoJSON mode with up to 100,000 features (see [Adding data](adding-data.md#files)). A layer the panel keeps, such as a tiled or streamed one, has no features in GeoLibre for the designer to read, so the Popup section does not appear for it. The panel's own **Popup** checkbox opens a separate, unstyled attribute table on click; it is off by default so the two do not both answer the same click. Tick it only if you want the control's raw table back.

GeoLibre can keep a layer of more than 50,000 features in columnar storage rather than as a list of features, as it does for most large files dropped on the map. Such a layer is designed here like any other, with one difference: the expression builder previews an expression on the layer's first 500 features instead of all of them, and says so under the preview. `@feature_count` and **Rank in layer** still cover the whole layer.

Fields you hid or excluded from the [attribute table](attribute-table.md) stay out of the popup: the popup design selects from the visible fields and cannot re-expose a hidden one. A layer with nothing configured behaves exactly as before, and the whole design saves with the project, so it travels to the Python package and the MCP authoring tools as well.

## Raster styling

For raster layers the Style panel exposes image adjustments:

- **Brightness** (minimum and maximum)
- **Saturation**
- **Contrast**
- **Hue Rotate** (in degrees)

These let you tune the look of GeoTIFF, COG, and tile-based raster layers without changing the underlying data.

A WMS layer also gets a **Legend** section. **Get legend** shows the service's legend image, from the capabilities `LegendURL` when one is advertised or a `GetLegendGraphic` request otherwise; if the service has none, you can enter a legend image URL instead. **Add to map** places the legend on the map in an HTML control.

### Raster symbology and histogram stretch

GeoTIFF and COG layers add a **Raster symbology** section with a **Render mode**:

- **Single band (pseudocolor)** draws one **Band** through a colormap, which can be reversed or replaced with your own colors, and optionally **Classify into discrete classes** (equal interval, quantile, or manual breaks).
- **RGB composite** maps three bands to red, green, and blue.
- **Index (normalized difference)** computes an index such as NDVI from two bands.

**Min** and **Max** set the stretch range (left empty, they show `auto`), and **Stretch** (**Linear**, **Logarithmic**, or **Square root**) and **Gamma** shape it. **No data** reads the nodata value from the file, renders every pixel, or uses a custom value.

Under **Histogram**, a single-band (unclassified) or RGB raster shows the distribution of its pixel values with the active stretch window shaded between two handles:

- **Drag a handle** to set the minimum or maximum; the **Min**/**Max** inputs follow, and typing a value moves the handle.
- From the keyboard, focus a handle and use the arrow keys, with `Shift` or `Page Up`/`Page Down` for steps ten times larger and `Home`/`End` for the ends.
- An **RGB composite** shows one histogram per channel, each with its own **Min** and **Max**. Editing one channel pins the others at their current automatic range so they do not jump.
- With no range set, the automatic window is the 2nd to 98th percentile of the band.

For a single-band or index raster that is not classified, **Viewport stretch** fits the range to the pixels currently on screen instead: **Viewport min / max**, **Viewport 5–95 percentile**, or **Viewport mean ± 2 standard deviations**, then **Apply to viewport**. Tick **Update automatically when the map moves** to keep refitting as you pan and zoom. The stretch is saved with the layer.

### Spectral profile

For a **multiband** raster — a stacked Landsat or Sentinel scene, a NetCDF/HDF cube, or any COG with more than one band — the Style panel adds a **Spectral profile** chart of one pixel's value across every band.

Turn on **Identify** for the layer in the [Layers panel](layers.md), then click the map. Each click adds a numbered dot on the map and a matching curve in the chart, so you can click water, vegetation, and asphalt and compare the three responses side by side. Up to six points are compared at once; older points age off as you add more.

- The chart plots against **wavelength** when the file declares one wavelength per band, and against **band number** otherwise. A wavelength list that doesn't match the band count is ignored rather than trusted, so a stale one can't mislabel the axis.
- Only the tile containing the clicked pixel is fetched, not the whole scene, so profiling a large remote COG stays fast.
- **Pop out** floats the chart in a draggable, resizable window over the map; **PNG** and **CSV** export it.

Single-band rasters produce no profile — use Identify on its own to read the pixel value. Clicks outside the raster, or on a pixel that is nodata in every band, are dropped without disturbing the points you have already collected.

A remote GeoJSON, GeoParquet, or vector PMTiles layer opened with the `data` URL parameter can receive a GeoLibre/MapLibre vector style through `style`. A remote COG can receive a raster style instead. Raster URL styles support band mode and selection, rescale ranges, colormap and reversal, nodata, opacity, gamma, stretch, and normalized-difference index presets. See the [remote data examples](embedding.md#open-remote-data).

## Legends and colorbars

To display a legend or a continuous colorbar on the map, open them from the [Controls menu](map-controls.md). They reflect the styling you set here.
