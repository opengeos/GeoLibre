# Attribute Table

The **Attribute table** shows the records of a vector or DuckDB layer. Open it
from the layer's actions menu in the [Layers panel](layers.md) with
**Open attribute table**. It is available for GeoJSON layers (including files
loaded from disk and layers produced by processing tools), CZML layers,
[Add Data → Vector Layer](adding-data.md) layers, and DuckDB query layers.

![The attribute table docked below the map, showing a vector layer's records and its toolbar](https://assets.geolibre.app/images/geolibre-attribute-table.webp)

The table docks along the bottom of the window. Drag its top edge to resize it,
or use the buttons at the end of the toolbar to collapse, expand, or close it.
Rows are virtualized, so large layers scroll smoothly; there is no paging and no
row limit, but sorting, searching, and the dialogs work over every row in
memory.

## The toolbar

| Button                                        | What it does                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Edit** / **Save**                           | Turn on inline editing, then commit the changes. See [Editing values](#editing-values).                                                                                                                                                                                                                              |
| **Add field**                                 | Add a field to the layer. See [Managing fields](#managing-fields).                                                                                                                                                                                                                                                   |
| **Calculate**                                 | Open the [Field calculator](#field-calculator).                                                                                                                                                                                                                                                                      |
| **Fields**                                    | Show or hide columns (**Show fields**, **Show all fields**).                                                                                                                                                                                                                                                         |
| **Explore**                                   | Open the [Column explorer](#column-explorer).                                                                                                                                                                                                                                                                        |
| **Statistics**                                | Summary statistics for one field. See [Field statistics](#field-statistics).                                                                                                                                                                                                                                         |
| **Charts**                                    | Chart one or two fields. See [Charts](#charts).                                                                                                                                                                                                                                                                      |
| **Dashboard**                                 | Open the [Dashboard](processing.md#dashboard) with this layer preselected.                                                                                                                                                                                                                                           |
| **Refresh**                                   | Re-read the features from the source to pick up changes made elsewhere, such as edits by other clients of a service. Shown for layers that can be [refreshed](layers.md#refreshing-live-layers); on desktop, a layer read from a local file is reloaded from disk. Disabled while an ArcGIS layer has unsaved edits. |
| **Export**                                    | Write the layer to a file. See [Exporting](#exporting).                                                                                                                                                                                                                                                              |
| **Search attributes...**                      | Show only rows whose values (or id) contain the text, ignoring case.                                                                                                                                                                                                                                                 |
| **Zoom to selection**                         | Zoom the map to each new selection.                                                                                                                                                                                                                                                                                  |
| **Show All Features** / **Show Selected (n)** | Show every record, or only the selected ones.                                                                                                                                                                                                                                                                        |
| **Clear selection**                           | Deselect everything.                                                                                                                                                                                                                                                                                                 |

**Add field**, **Calculate**, and **Fields** appear for editable GeoJSON layers
when you are not editing. **Explore**, **Statistics**, **Charts**, and
**Dashboard** are hidden while editing. On a narrow screen the buttons show only
their icons.

The footer reports the number of features, how many are shown when a search or
**Show Selected** narrows the list, and how many are selected.

## Reading and navigating

- **Sort** by clicking a column header: ascending, then descending.
- **Resize** a column by dragging its border. Column widths are not saved.
- **Open links**: a cell that holds a URL shows a link that opens in your
  browser.

## Selecting features

The table and the map share one selection:

- Click a row to select it, `Ctrl`/`Cmd` + click to add or remove a row,
  `Shift` + click to select a range, and `Shift` + `Ctrl`/`Cmd` + click to add a
  range.
- Selected rows are highlighted on the map, and a feature picked on the map
  scrolls the table to its row.
- **Zoom to selection** keeps the map framed on the selection as it changes, and
  **Show Selected (n)** narrows the table to it.

For selections by rule rather than by hand, use the **Edit** menu (also on the
layer's actions menu):

| Command                                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Select by Expression...**                | Select features matching an expression, built by hand or with **Expression builder...**. **Modify current selection by** creates a new selection, adds to it, removes from it, or selects within it. The same dialog can instead **Filter layer** to save the expression as the layer's filter.                                                                                                                                                                                                                                                                                                |
| **Select by Location...**                  | Select features that intersect, are within, contain, or are disjoint from the features of another layer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Invert Selection** / **Clear Selection** | Flip or empty the selection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Zoom to Selection**                      | Fit the map to the selected features.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Show edge lengths**                      | Label each side of the selected polygons with its length, in the units of the **Scale bar units** setting. A side runs from corner to corner, so a densified straight side or a curved frontage gets one label. Lengths are measured on the ellipsoid, like the measure tool. Labels too long for their side on screen appear as you zoom in. A selection with more than 2,000 sides or 50,000 polygon ring positions gets no labels at all, and zooming in does not bring them back: select fewer polygons or simplify dense geometry to see them. Available on the MapLibre and Mapbox maps. |
| **Pin feature to compare** | With one feature selected, pin it, then hover other features on its layer: the tooltip lists the fields where the hovered feature differs, with the difference for numbers (`+42,000`) and the pinned value for text. It uses the fields, labels and number formats of the layer's popup, and never shows a hidden field. The pin is a snapshot of the feature's attributes when you pinned it. **Stop comparing** removes it. Available on the MapLibre, Mapbox and ArcGIS maps. |
| **Find similar features...** | Pick one feature and list the features of its layer most like it by their attributes, selected on the map. In the **Edit** menu only. See [Finding similar features](#finding-similar-features). |
| **Export Selected Features as Layer**      | Copy the selection into a new layer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The layer's actions menu also has **Select features**, which draws a selection
on the map by click, rectangle, polygon, freehand, or radius.

## Finding similar features

**Edit → Find similar features...** takes one feature and lists the features of
its layer most like it by their attributes: the parcels most like this one, the
towns most like that one. It compares attribute values only, never geometry or
location.

1. Select one feature, on the map or in the table, and choose **Edit → Find
   similar features...**. With no single feature selected the panel opens and
   waits: select one, then choose **Use the selected feature**.
2. Under **Compare by**, tick the fields that should count. The layer's number
   fields are ticked to begin with, up to the first twelve, leaving out row
   identifiers (`id`, `fid`, `gid`, `oid`, `objectid`, `ogc_fid`). Text and
   yes/no fields can be ticked too. **Number fields** goes back to that
   starting set and **None** clears it.
3. The panel lists the closest features, closest first, and selects them
   together with the picked one, so the map highlights them and **Zoom to
   Selection**, **Export Selected Features as Layer** and the table's **Show
   Selected** work on them. **Results to show** sets how many: 5, 10, 25 or 50.

Each result carries a percentage and the reasons for it: the fields it is
closest to the picked feature on and, where one stands out, the field it is
furthest apart on. Click a result to zoom to it and see every compared field
beside the picked feature's value. **Find features similar to this one**
searches again from that result, so you can walk from match to match. The
fields ticked are kept while you stay on the same layer.

How the percentage is worked out:

- A **number** field is compared by where each value stands among the layer's
  values, not by its size: the lowest value stands at 0, the highest at 1, and
  the rest by how many values lie below them, with equal values sharing a
  place. Two features are as far apart on the field as their standings are.
  That way a field does not count for more because of its units, and one
  extreme value cannot flatten it. With a single city of 2,400,000 residents
  among towns of a few hundred to a few thousand, comparing by size would make
  every town look alike; by standing, they still differ.
- A **text** or **yes/no** field either matches exactly or does not, and a
  difference counts as much as the lowest against the highest value of a
  number field. A field is compared as a number only when every value it holds
  is a number, so numbers stored as text, dates, and fields that mix numbers
  with text match exactly or do not, as text does.
- The percentage is the average over the fields compared, rounded. 100% and 0%
  are kept for the exact ends, so a near match of 99.6% reads 99%. A feature
  with no value in a field is compared on the others, and its result says so
  ("Compared on 3 of 4 fields"). Features with the same average are listed by
  how many fields they were compared on, most first, then in the layer's own
  order.

What it works on, and where it stops:

- The fields offered are those the layer shows: a hidden or excluded field is
  not offered, and neither is one that cannot tell two features apart because
  it holds a single value throughout. Pictures stored in the data are not
  compared. A field's label and number format are the ones the layer's popup
  gives it, and calculated fields and joined fields count like any other.
- It searches the features GeoLibre holds for the layer: a GeoJSON-backed
  layer, a SQL Workspace result added as a layer included, or a large layer
  kept in its packed form. A vector tile layer and a DuckDB query layer hold
  no features to compare: with a feature of one selected, the panel says so.
- It compares every feature of the layer, including ones hidden on the map by
  a filter, a quick filter, a floor choice, the Time Slider or rule-based
  symbology, and notes that when one of them narrows the layer.
- An OGC API Features, Iceberg or cloud warehouse layer whose download stopped
  at its feature limit is searched with a note that the features not loaded
  are left out. Other downloads that stop early, such as an ArcGIS layer added
  with a feature limit, are not marked as partial, so they are searched
  without the note.
- An ArcGIS feature layer that loads by viewport, a cloud warehouse layer set
  to re-query when the map viewport changes, and a layer of wind arrows are not
  searched: they hold only the features in view, and those change as the map
  moves.
- On a large layer that GeoLibre keeps only in its packed form (a dropped file
  of more than 50,000 features, for example), the results are listed and
  selected and a click still zooms to one, but the map does not draw a
  selection highlight on such a layer, for this or any other selection.
- Nothing about a search is saved with the project. Closing the panel forgets
  the picked feature and leaves the selection as it is.

Features that carry foundation-model embeddings can also be searched by those,
with **Processing → Embedding Similarity & Few-Shot**.

## Managing fields

Each column header has a **…** menu with:

- **Rename field**: edit the name in the header; `Enter` saves and `Esc`
  cancels. Styles and labels that use the field follow the new name.
- **Hide field**: hide the column (bring it back from **Fields**).
- **Exclude field on export** / **Include field on export**: keep the column in
  the table but leave it out of exported files.
- **Move left** / **Move right**: reorder the columns.
- **Delete field**: remove the field from every feature, after a confirmation.
  This cannot be undone, and it clears any style or label that used the field.

**Add field** asks for a **Field name**, a **Type** (Text, Number, or Boolean),
and a **Default value** for the existing features. A field's type cannot be
changed after it is created; calculate a new field instead.

Hidden fields, column order, and export exclusions are saved with the project.
Field management is not available for DuckDB layers or Add Vector Layer layers,
which are read-only here.

## Calculated fields

GeoLibre has two kinds of calculated field.

### Field calculator

**Calculate** writes values into a field once, like QGIS's field calculator. The
expression itself is not kept.

1. Under **Target field**, choose **Update field** (an existing field) or
   **Create field** (type a new name), and an **Output type**: **Auto (keep
   computed type)**, Text, Number, Integer, Boolean, or Date (`YYYY-MM-DD`).
   The type chosen for a new field is declared on the layer (see below); for
   an existing field with a declared type, **Auto** means that type.
2. Write the **Expression**. Refer to a field by its name, or as
   `props["field name"]` when the name has spaces or punctuation; click a field
   or function chip to insert it. `$index` is the row number, and `PI` and `E`
   are available.
3. Check the live **Preview:**, optionally tick
   **Only update the selected features**, and press **Calculate**.

Available functions: `abs`, `ceil`, `floor`, `sqrt`, `exp`, `ln`, `log10`,
`pow`, `min`, `max`, `round(x, digits)`, `toNumber`, `toString`, `upper`,
`lower`, `trim`, `length`, `concat`, `substr`, `replace`, `isNull`, `coalesce`,
and `iif(condition, then, else)`. Geometry measures are `$length(unit)`,
`$perimeter(unit)`, and `$area(unit)`; the **Geometry:** row inserts them with a
unit for you, offering only the measures that fit the layer's geometry. Lengths
take `meters` (the default), `kilometers`, `miles`, `feet`, `yards`, or
`nautical-miles`; areas take `square-meters` (the default),
`square-kilometers`, `square-miles`, `hectares`, `acres`, or `square-feet`.
They are geodesic measures on the WGS 84 ellipsoid, or on the project's
ellipsoid when it describes another body. A polygon is measured as the smaller
of the two areas its ring bounds, so one covering more than half the globe gets
the area outside it.

```text
round($area("square-kilometers"), 2)
iif(pop > 100000, "city", "town")
upper(concat(name, " (", state, ")"))
```

A row whose expression fails is written as null, and a message says how many
did.

Expressions run in a sandboxed evaluator that understands field names,
`props["…"]`, `$index`, the functions and constants above, arithmetic,
comparisons, `&&`, `||`, `??` and `condition ? a : b`. Nothing else resolves:
there are no browser globals, no `Math.`, no method calls on values
(`name.length`, `name.toUpperCase()`) and no nested property access; use the
functions instead (`length(name)`, `upper(name)`). Under **Advanced**, **Allow
JavaScript expressions** switches the calculator to full JavaScript. A
JavaScript expression can reach everything the application window can,
including files and the network, so enable it only for expressions you wrote
yourself. The switch is kept on this computer, not in the project.

A field created as **Integer** or **Date**, and any type chosen when a field
is added, is declared on the layer and saved with the project. Cell edits,
default values and calculator results are coerced to the declared type, and a
value that does not fit is flagged before the save. The Field Collection form
applies the same declarations when it captures a feature; the geo editor's
attribute panel uses the field types configured in its own settings.

### Virtual fields

A virtual field is recomputed from an expression whenever the data changes,
like a QGIS virtual field. Add one in the layer's **Style** panel under
**Virtual fields** → **Add virtual field**, with a **Field name** and an
**Expression** in MapLibre expression syntax, for example
`["/", ["get", "pop"], ["get", "area_km2"]]`. **Open builder** opens the
Expression Builder.

Virtual fields are saved with the project and can be switched off without being
deleted (**Apply this virtual field**). In the table they are read-only and shown
in italics with a function icon; you can style, label, and filter by them like
any other field.

## Joins

A join adds the fields of another table to a layer by matching a key, like a
QGIS table join. Joins live in the layer's **Style** panel under **Joins**:

1. **Add join**, then choose the **Join layer**: any other layer with features
   (its geometry is ignored). To join a spreadsheet, use **Choose file** to load
   a CSV, TSV, TXT, or Excel file (with **Worksheet** and **Delimiter**
   options) as a table layer first.
2. Pick the **Join field** in the join layer and the **Target field** in this
   layer.
3. Choose the **Fields to join** (all but the key by default) and an optional
   **Field name prefix**, such as `census_`.
4. **Add**.

How a join behaves:

- It is a left join: every feature is kept, and features without a match get
  null in the joined fields. Each join reports how many features matched and how
  many join rows went unmatched.
- Keys are compared as text, so `5` matches `"5"`. Empty keys never match.
- It is one-to-one: when several join rows share a key, the first wins.
- A joined field whose name already exists on the layer is skipped; use a
  prefix to avoid clashes.
- The join is live: it re-runs when either layer changes, and it is saved with
  the project. **Apply this join** switches it off without removing it.

Joined fields are read-only in the attribute table; edit the source table
instead. For a permanent, one-off join (including an inner join), use
**Processing → Vector → Join → Attribute join**, which writes a new layer.

## Attribute forms

An attribute form controls how each field is edited, like QGIS's attributes
form. Set it up in the layer's **Style** panel under **Attributes Form**, with
**Configure field** for each field:

| Setting                                                | Effect                                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Edit widget**                                        | **Text**, **Number**, **Range**, **Checkbox**, **Date**, **Value map** (a dropdown), or **Photo** (a picture stored in the field, in Field Collection). |
| **Alias**                                              | A friendlier label for the field in forms.                                                                                                              |
| **Required**                                           | The field must have a value.                                                                                                                            |
| **Value map entries**                                  | One per line, as `value` or `value=Label`.                                                                                                              |
| **Min**, **Max**, **Step**                             | Bounds for Number and Range widgets (Step for Range).                                                                                                   |
| **Constraint expression** / **Constraint description** | A MapLibre expression the value must satisfy, and the message shown when it does not.                                                                   |
| **Visibility expression**                              | Show the field only when the expression is true.                                                                                                        |
| **Default value**                                      | Fills the field when a new feature is captured in Field Collection. See [Default values](field-collection.md#default-values).                           |

When you edit the table, value-map fields become dropdowns, checkbox fields
become checkboxes, and number, range, and date fields get typed inputs. A cell
that breaks a rule turns red with the reason (for example "A value is required"),
and **Save** is blocked until it is fixed. Only problems your own edits
introduce are flagged, so existing data that breaks a rule does not stop you
saving other changes.

The same form drives [Field Collection](field-collection.md), so a layer set up
here captures observations with the same widgets and rules. Aliases are used in
forms, not as table headers. Attribute forms are not available for DuckDB
layers.

## Quick filters

Quick filters are point-and-click filters on the map, saved with the layer. Add
them in the layer's **Style** panel under **Quick filters** → **Add a filter…**,
one per field. Depending on the field, a filter is a list of **Values** with
counts, a numeric **Range**, a span of **Dates**, or a **Text** match
(contains, starts with, or is exactly). See
[Quick filters](styling.md#quick-filters) for the details.

Quick filters hide features on the map only: they do not narrow the attribute
table and do not change the selection. To filter the table, use
**Search attributes...** or **Show Selected**.

## Column explorer

**Explore** profiles every field in the layer at once: its type, how many
records are populated, how many are null, how many distinct values it holds, and
the shape of its distribution — a ranked bar chart of the commonest values for
text fields, a histogram with min, mean, and max for numeric ones. Filter the
field list by name, and set the **Scope** to all features or only the filtered
ones.

![The Column explorer, profiling the type, completeness, and distribution of every field in a layer](https://assets.geolibre.app/images/geolibre-column-explorer.webp)

It is the fastest way to answer "what is actually in this data?" before styling
or filtering it — a field that is 90% null, or a "numeric" field with one
non-numeric outlier, shows up immediately.

## Field statistics

**Statistics** summarizes one **Field** over a **Scope** of all, filtered, or
selected features. Every field reports **Count**, **Nulls**, and **Unique**; a
numeric field adds **Non-numeric**, **Min**, **Max**, **Mean**, **Median**,
**Std dev**, and **Sum**, while a text field lists its five most frequent values
with their counts. **Copy** puts the whole summary on the clipboard.

![The Field statistics dialog summarizing a numeric field](https://assets.geolibre.app/images/geolibre-field-statistics.webp)

## Charts

**Charts** plots the layer without adding anything to the project:

| Chart         | Options                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------- |
| **Histogram** | A number field and **Bins** (1 to 50).                                                             |
| **Scatter**   | An **X axis** and **Y axis** field; up to 2,000 points.                                            |
| **Bar**       | A **Category** and an **Aggregate** (Count, Sum, or Average); up to 20 bars.                       |
| **Line**      | A number field against row order.                                                                  |
| **Box plot**  | A number field.                                                                                    |
| **Pie**       | A **Category** and an **Aggregate** (Count or Sum); up to 8 slices, the rest grouped as "(other)". |

Charts use all features. **Download** saves the chart as a PNG image or an SVG.

![The Charts dialog showing a histogram of a numeric field](https://assets.geolibre.app/images/geolibre-attribute-charts.webp)

Charts here are throwaway views. For charts that are saved with the project and
cross-filter each other, build them in the [Dashboard](processing.md#dashboard)
instead.

## Editing values

GeoEditor's **Sketches** layer supports editing attributes and adding fields
such as `stroke`, `fill`, and `marker-color`. Create and delete sketch features
with GeoEditor. Geoman's internal `__gm_*` shape metadata is hidden in
the Sketches table and retained for geometry editing. Ordinary attributes such
as `height`, `width`, and `text` are preserved when GeoEditor reloads features.

The properties popup automatically includes public text, number, and boolean
fields from Sketches or the vector layer being edited. Nested or mixed-type values remain read-only, even when configured explicitly. Boolean fields offer true, false, and an unset option so unrelated edits preserve null values.

In **Settings → GeoEditor**, configure additional fields or override existing
field labels, types, and geometry scopes by name. These settings are saved with the project and apply
to the active editor. Turn off **Open feature properties after drawing** to
stop the automatic popup. Select an existing feature with GeoEditor to edit its
properties. For an existing vector layer, the form saves into the edit session;
the layer’s **Save** commits the session and **Cancel** discards its changes.

Click **Edit** to turn the cells into inputs. Changed cells are highlighted;
**Save** commits them and the reset button discards every unsaved edit.

Pending edits are kept separately for each layer during the current project
session, including when you switch layers or close and reopen the table. Return
to a layer to resume editing, then use **Save** or the reset button. Drafts are
not written to the project file until you press **Save**; saving the project
does not keep them. Reloading or closing the browser tab raises the browser's
leave-page warning, except where the project cannot be saved at all (the viewer
layout, a hidden toolbar, or a deployment or role without saving); there, save
or cancel the drafts before reloading. Closing the desktop window, or starting,
opening, importing, restoring or duplicating a project, asks first and names the
layers whose drafts would be lost. A cell that holds an object must contain
valid JSON before you can save.

If the source changes while drafts are pending, saving and exporting are blocked
when an edited row is missing or a row without an ID has changed at its original
position. The drafts are retained. Restore the original rows to save them, or
cancel the drafts and re-enter the values against the current data.

Layer-menu exports and source writes also stop when pending drafts cannot be
applied, including when the table is unmounted. Open this layer's attribute
table to save, correct, or cancel its drafts, then retry the export or write.

While geometry editing is active, attribute drafts are paused. Finish or cancel
the geometry edit to resume attribute editing. Drafts on features with stable
IDs can then be saved. For a feature without an ID, a geometry change also
makes its positional target uncertain, even if its attributes did not change.
Saving and exporting stay blocked after the geometry session ends; the draft
remains available. Restore the original geometry to save it, or cancel the
draft and re-enter it against the edited feature. This conservative rule also
prevents applying a draft to another feature after a reorder.

- Joined, virtual, and editor-tracking fields are read-only.
- **Edit** is unavailable while you are editing geometry, and for Add Vector
  Layer layers.
- `Ctrl`/`Cmd` + `Z` undoes saved layer changes (not while you are typing in a
  cell).
- To write edits back to the file, service, or database the layer came from,
  use the layer's **Save edits to source file** (or the ArcGIS, PostGIS, and
  SQL Server equivalents).

Combine this with the **GeoEditor** plugin to edit geometry and attributes
together. See [Managing Layers](layers.md).

## DuckDB layers

Layers produced by the [SQL Workspace](sql-workspace.md) or added from a
[DuckDB source](adding-data.md#databases) behave like vector layers here, with
identify, selection, sorting, search, statistics, and charts. Edits change only
the rows held in memory, and **Add field**, **Calculate**, **Fields**, the
column menus, attribute forms, and **Export** are not available for them. Export
a DuckDB result from the SQL Workspace instead.

## Exporting

**Export** writes the layer, including unsaved edits, as GeoJSON, GeoParquet,
GeoPackage, KML, KMZ, a zipped Shapefile, or CSV (attributes only). Line layers
also export as an encoded polyline (precision 5 or 6). Fields marked
**Exclude field on export** are left out, and a Shapefile export warns when
field names are cut to the format's 10-character limit.

The same formats are available from **Layer actions → Export** in the
[Layers panel](layers.md). The [SQL Workspace](sql-workspace.md) exports query
results as CSV or GeoParquet, and the [Conversion tools](processing.md#conversion)
write cloud-native formats.
