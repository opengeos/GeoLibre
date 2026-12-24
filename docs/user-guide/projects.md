# Projects

A GeoLibre project captures your whole workspace in a single `.geolibre.json` file: the map view, the basemap, every layer with its source and style, map preferences, plugin state, and environment variables. Everything in this section lives under the **Project** menu.

!!! note "Some entries may be hidden"
    The Project menu is filtered by the active [UI profile](../ui-profiles.md), and a few entries are desktop-only. If an item described below is missing, check the profile in use and whether you are running the browser build.

![The Project menu](https://assets.geolibre.app/images/geolibre-project-menu.webp)

## New

**Project → New...** starts a fresh project. GeoLibre offers to save the current project first, then resets the layers, map view, controls, and plugin state to defaults.

The **New project** dialog names the project and picks its starting basemap: the OpenFreeMap styles, the Protomaps styles (when the build offers them), a **Regional** group, sections for the Moon, Mars, and other celestial bodies, a blank background, or a custom MapLibre style or PMTiles URL. Templates you saved with **Save as template...** appear above the basemaps under **Saved Templates**.

![The New project dialog, with a project name field and the basemap gallery](https://assets.geolibre.app/images/geolibre-new-project.webp)

The collapsible **Examples** section lists a few curated starter projects from the [Gallery](../gallery.md). Clicking one downloads it from `assets.geolibre.app` and opens it as an unsaved copy, the same way **Open From → URL** would. It needs an internet connection; if the download fails, the dialog stays open on your current project and says which example could not be opened.

## Open

**Project → Open From** has three sources:

- **File...** opens a `.geolibre.json` file from disk. The browser build uses the browser's file picker.
- **URL...** loads a public `.geolibre.json` from an HTTP or HTTPS URL. This works in the browser too and adds the project to your recent list.
- **Gallery...** browses the shared project gallery and opens any entry with one click.

**Project → Open Recent** lists the projects you have opened before, each with its name, path, and the time you last opened it. Click an entry to reopen it, use the small remove button to drop a single entry, or choose **Clear Recent Projects** to empty the list. On the desktop app the recent list persists across sessions. In the browser, a URL-based entry reopens directly, while an entry for a local file asks you to pick the file again, because a browser cannot reopen a file on disk by itself.

!!! note "Loading a project at startup"
    You can open a project directly by passing its URL with the `url` query parameter, for example `?url=https://share.geolibre.app/you/project.geolibre.json`. See [Embedding & Sharing](embedding.md).

    On the desktop app you can also have GeoLibre reopen the last local project — or one specific local project — every time it launches; remote share links are never replayed on launch. See [Settings → Startup](settings.md#startup). A project URL in the address bar always takes precedence over that preference.

## Save and Save As

- **Save** writes back to the project's existing file path.
- **Save As...** prompts for a new name and location.

Both capture the current map view, basemap, layers, styles, preferences, and plugin state at the moment you save. Projects that were opened from a URL have no writable local path, so both Save and Save As fall back to the save dialog. In the browser build, saving uses the browser's save dialog where it has one (Chromium-based browsers); elsewhere it asks for a file name and downloads the project to your downloads folder.

When you save a project to a file in the browser and it has GeoTIFFs loaded from your computer, GeoLibre asks whether to embed them and shows how much they add to the file. A local vector layer and a local GeoTIFF share one question:

- **Embed data** stores the raster bytes in the project file, up to 64 MiB of GeoTIFFs in total. Opening the file restores the rasters and their styles without picking the TIFFs again. The data goes to anyone you send the file to.
- **Save without data** leaves the rasters out, including any that an earlier save embedded. You have to add them again after reopening the project.

GeoLibre remembers the answer while the project is open and asks again if the rasters grow past the size you accepted. It also warns if a raster could not be included. The desktop app reopens local GeoTIFFs from disk, so it only asks when the project you opened already has embedded rasters. Remote COGs continue to load from their URLs.

**Project → Duplicate project** copies the open project into a new, unsaved one, so you can branch off an experiment without touching the original file.

## Project history and crash recovery

GeoLibre autosaves the project as you work. Three seconds after a change settles — a layer added, a style edited, the camera moved — it writes a snapshot to your browser's local IndexedDB storage. Autosaves never touch your `.geolibre.json` file; only **Save** does that.

**Project → History...** lists the snapshots for the current project, newest first, each summarized by its layer count and zoom level. **Restore** loads a snapshot back into the workspace, as an undoable step so you can back out of it. There is no manual delete here — snapshots age out on their own once a cap is hit.

**Compare** shows what changed between a snapshot and the current project, or between two snapshots (pick one under **Compare with**). Changes are grouped into collapsible sections: layers added, removed, renamed, reordered or restyled (each changed style, label, filter and source setting with its before and after value, plus counts of embedded features added, removed and modified), the camera, basemap and projection, plugins, and the project title, details and preferences. When comparing against the current project, **Restore this layer** brings back the snapshot's version of a single layer — or re-adds one you deleted — without touching the rest of the project; **Undo** reverts it. Re-adding a deleted layer also brings back what deleting it removed: its dashboard widgets, comments on its features, its legend order and overrides, its story-map chapter opacity steps, its visibility in other map panes, and Print Layout table, chart or atlas blocks that used it. Anything you changed since the snapshot keeps your change, for example a Print Layout block you pointed at another layer.

History keeps up to 20 snapshots, with 10 MiB per snapshot and 50 MiB total for project state. Embedded GeoTIFFs share a separate 86 MiB allowance, and snapshots reuse the stored bytes. If a project's rasters do not fit next to the latest snapshots of your other projects, GeoLibre still autosaves its edits but leaves the rasters out. Older snapshots age out as storage fills.

!!! note "Crash recovery is a standalone-browser feature"
    In the browser build, and outside an embedded (iframe) session, GeoLibre marks the session open while you work. If the tab or browser goes away without closing cleanly and a newer autosave exists than your last explicit save, the next launch offers **Recover unsaved work?** with the option to restore or discard it. The desktop app and embedded deployments keep the history list but do not show this prompt.

Snapshots are stored per project — keyed by file path, or by name for a project you have not saved yet — and live only on the device that made them. They are not uploaded, not shared, and not part of the `.geolibre.json` file.

## Importing a QGIS project

**Project → Import → Import QGIS Project…** reads a QGIS `.qgs` or `.qgz` project and rebuilds it as a GeoLibre project: its layers, layer groups (including nested ones), group visibility, layer order, styling, the saved map view, and each layer's attribute form.

Layers QGIS reads over HTTP through GDAL's `/vsicurl/` (GeoJSON, GeoParquet, GeoPackage, FlatGeobuf, KML and the other vector formats GeoLibre opens) are downloaded and loaded. WMS layers and XYZ tile layers become GeoLibre tile layers; WMS tiles are requested in Web Mercator whatever CRS the QGIS layer used. WMTS layers are listed as skipped, so add those services from **Add data**. When the project has no saved map canvas, the map opens at the project's default view extent (Project Properties → View Settings).

Every layer of a multi-layer GeoPackage is read from its own table. A GeoPackage table without geometry (a lookup list, a table of reviews or photos linked to a point) is imported as a table layer: it draws nothing on the map, its rows open in the attribute table, dropdowns read from it, and records can be added to it. A geometry-less table in any other format is listed as skipped.

### Forms from QGIS and QField

A project prepared in QGIS for field work with QField keeps its form setup, so the same project collects data in GeoLibre without rebuilding the forms. For each layer the importer reads:

| QGIS form setting | In GeoLibre |
| --- | --- |
| Edit widgets | **Value Map** becomes a dropdown, **Range** a slider or number box with its bounds, **Checkbox** a checkbox (or a two-entry dropdown when it stores custom values such as `Y`/`N`), **Date/Time** a date picker (a field that also stores a time stays a text box so the time is kept). **Hidden** fields stay hidden but are still saved. |
| **Value Relation** and **Relation Reference** | A dropdown that lists the linked layer's rows as they are now, so a record you just added can be picked. If the linked table is not part of the project, the entries are a snapshot taken at import. A table with more than 1,000 distinct values, or a widget that allows several selections, is left as a text box. |
| **Attachment** (a picture) | A photo field: pick or take a picture and it is stored with the feature. See [Linked records and photos](field-collection.md#linked-records-and-photos). |
| Drag-and-drop form layout | Fields appear in the layout's order under its tab and group titles. A field the layout leaves out is not shown but is still saved, so a hidden ID keeps its default. |
| Relations | After saving a record, Field Collection offers to add records to the layers that link to it. See [Linked records and photos](field-collection.md#linked-records-and-photos). |
| Field aliases | The field's label. |
| **Not null** constraints | A required field. Constraints QGIS only warns about are not enforced. |
| Constraint expressions | Converted when they use comparisons, `AND`/`OR`/`NOT`, arithmetic, `IS NULL`, `IN`, and text length or case functions. As in QGIS, an empty value passes. |
| Default values | Kept as written, including QField's GPS variables. See [Default values](field-collection.md#default-values). |
| **UUID Generator** | A text field that defaults to `uuid()`. |

A layer that has a form becomes a [Field Collection](field-collection.md) layer, ready to capture into, and its form can be reviewed and changed in the **Style** panel under **Attributes Form**. Anything that could not be carried over (a default that looks up another layer, a constraint using an unsupported function, a linked table that could not be read) is listed per field when the import finishes.

### Symbology from QGIS

A layer's renderer is read the same way **Import layer styles** reads a `.qml` file: a single symbol, **Categorized**, **Graduated**, and **Rule-based** renderers become the matching GeoLibre style mode, with each class's color and label and the rule filters GeoLibre's expressions can express. A point cluster or displacement renderer is read through to the symbols it wraps; the clustering itself is not carried over. Rules whose filter cannot be converted, labels built from an expression rather than a field, and marker shapes with no equivalent are listed per layer when the import finishes. A class drawn only with an SVG or pattern fill has no color to read and keeps the layer's base color.

The layer's existing features are still read from the QGIS data file. Once you capture a new feature into it, GeoLibre keeps that layer's features in the `.geolibre.json` project instead, so the capture is saved with the project and the original file is left untouched. A photo field stores the picture inside the project rather than as a file next to it, so QField's automatic file naming for attachments does not apply; give the record a name field with a default value instead. Rows that already hold a file path keep it as text. Relation widgets placed inside a parent's form are not drawn there: child records are added from the prompt that follows a save.

The importer targets file-based vector layers plus rasters the app can open, and it reports what it could not bring across rather than failing the whole import — you get the project plus a list of skipped layers and the reason (an unsupported data provider, an unsupported file format, a missing source, a network share path, or a remote source). Layers skipped for the same reason are grouped into one line with a count, so a project where hundreds of layers share one root cause reads at a glance; expand a group to see the layer names. In the browser build, layers that reference a local path on disk are listed as skipped because a browser cannot reopen those paths; open the same project in GeoLibre Desktop to load them.

## Importing an ArcGIS Pro project

**Project → Import → Import ArcGIS Pro Project…** reads an ArcGIS Pro `.aprx` project or standalone `.mapx` map. GeoLibre reads the CIM JSON stored in the file directly, so ArcGIS Pro and ArcPy do not need to be installed.

An ArcGIS Pro project can contain several maps, but a GeoLibre project holds one. When the project has more than one 2D map, GeoLibre asks which one to import; a project with a single 2D map, or a `.mapx` file, imports straight away. 3D scenes are not offered. The importer preserves the saved extent, file-based feature layers and GeoTIFF rasters, nested groups, visibility, symbology (single symbol, unique values and graduated colours, described below), field-based labels, ArcGIS vector-tile portal items, cached map services, and hosted feature layers that name a FeatureServer sublayer. In the desktop build (other than the Mac App Store build), feature classes in a local File Geodatabase (`.gdb`) used by the chosen map are read through the Python sidecar once the map is chosen, and keep their place, group and symbol; their features are saved in the project, so it reopens without the geodatabase. Every geodatabase the map names is read, wherever it is on disk, and the import waits until all its feature classes are read, one at a time; check the Layers panel before saving or sharing a project imported from someone else's `.aprx`. A feature class that is no longer in its geodatabase, whose geodatabase cannot be read (for example because it has moved), or whose coordinate system cannot be detected is skipped with a warning. A feature layer loads live from its service after the project opens and uses GeoLibre's default style, not its ArcGIS Pro symbols and labels; when you are signed in to ArcGIS, the sign-in is used only for your portal's own host or, on ArcGIS Online, for services published by your own organisation on its hosting servers (`services.arcgis.com`, numbered hosts such as `services3.arcgis.com`, and regional hosts such as `services-eu1.arcgis.com`). On those hosting servers, a service URL whose path holds anything other than plain letters, digits, `_` and `-` between its slashes (such as percent-encoded characters or `;`) loads without the sign-in, so a secured layer at such a URL will not load. A service that cannot be reached is listed with the other skipped layers. The sign-in is not saved with the project, so when you reopen it, a service that needs a sign-in may not load; add that layer again from **Add Data** while signed in. Layers keep ArcGIS Pro's drawing order, including geodatabase layers and the rasters and services that finish loading after the rest of the project. Two exceptions: a GeoTIFF that has to be converted to a cloud-optimised GeoTIFF first is added on top of the map, outside its group; and a group's own layers stay together in one block, so a nested group can end up above the layers that sat over it inside its parent group. If you open another project while an import is still reading geodatabases or loading rasters or services, the import stops and adds nothing to the project you opened. Unsupported sources such as scenes, network-share paths and rasters stored in a geodatabase are listed, grouped by reason, after the rest of the project is imported; a `.gdb` raster has to be exported to GeoTIFF first. The browser and Mac App Store builds have no Python sidecar and cannot read a geodatabase, so they list those feature classes instead. Local data paths cannot be reopened by the browser build.

Layer symbology is carried over as follows:

- **Single symbol** layers keep their fill, outline, line or marker colour, transparency, outline width and marker size.
- **Unique values** on one field become rule-based styles: one rule per class, with the class's label, colour, outline and order, and an unchecked class switched off. The **all other values** class becomes the catch-all rule, switched off when ArcGIS Pro does not draw it, so unlisted values stay hidden as they do in ArcGIS Pro. Values are matched as ArcGIS Pro stores them, as text (a numeric field's `3` matches the stored `"3"`), and `<Null>` matches null or missing values; empty text is a separate value. Date fields are not matched reliably: ArcGIS Pro stores a date class as text that rarely equals the feature's value, so its features can fall to the **all other values** class, or be hidden when that class is off.
- **Graduated colours** become one rule per class. The first class covers its minimum up to and including its own break; each later class covers values above the previous break up to and including its own, as in ArcGIS Pro, and values outside the classes or empty are drawn only when the out-of-range symbol is on.

Symbology GeoLibre cannot reproduce exactly is listed after import, per layer: unique values on several fields (or on none) or from an Arcade expression, normalised or graduated-symbol class breaks, exclusion clauses, other renderer types (proportional symbols, dot density, heat maps and so on), symbols without a solid colour, visual variables, symbol layers such as hatching or markers along lines, fill or outline colours in a colour model GeoLibre cannot read, geometric effects such as dashes, alternate symbols ArcGIS Pro draws at other scales, and outline transparency that differs between classes. Point markers are drawn as circles in the marker's fill and outline colour, and a marker of any other shape (a square, a star, a font glyph) is listed too. A layer whose renderer cannot be reproduced still loads, drawn with its single or default symbol where that can be read, otherwise with GeoLibre's default style.

### Locating moved data

An ArcGIS Pro project records each layer's data folder as it was on the computer that saved it, often a Windows drive letter or a network share such as `\\server\gis`. In GeoLibre Desktop, when a shapefile, CSV or other single-file layer cannot be loaded from that location, the import report lists each saved folder with the layers that use it and a **Locate folder…** button. Choose the folder that now holds those files and GeoLibre loads them from there, in their saved group and under their saved names, where the import would have placed them had the files been found. Layers that still cannot be loaded stay listed while the report is open, so you can try another folder. Once you close the report, layers that were not located are left out of the project; import the project again to locate them later.

Only the folder you choose is read: GeoLibre does not search other folders, a choice applies only to the one saved folder it was made for, and the project file is not changed. File names directly inside the folder are matched exactly, or ignoring case when exactly one file matches, because Windows projects often record names in a different case from the file on disk; names inside subfolders must match exactly. Choose a folder on a local or mapped drive; a network-share (UNC) folder is refused, because a saved GeoLibre project does not reopen layers from one. Layers whose saved workspace is itself a file geodatabase or GeoPackage are not offered, as their data is not a file in a folder; a GeoPackage file kept in a folder workspace is.

## Templates

**Project → Save as template...** stores the current project as a reusable template in your personal library, with a name and an optional description. Enable **Strip data layers** to keep the basemap, layer groups, styles, legend, widgets, and layout while dropping the data layer content — useful for a house-style starting point that a team applies to new maps.

## Share

**Project → Share...** uploads the current project to `share.geolibre.app` and returns a public URL you can send to anyone or open in the live viewer. The shared file is the same `.geolibre.json` the app saves locally, so anyone who opens the link sees the same layers, styles, and map view. See the [Sharing & Embedding tutorial](../tutorials/sharing-embedding.md).

Connecting your account depends on the build:

- **Web app**: click **Sign in** in the Share dialog (or under **Share.GeoLibre account** in **Settings → Environment Variables**). A popup opens `share.geolibre.app`'s consent page; approving it connects the app, and the sign-in is kept for the browser session. Session expired prompts offer a one-click re-sign-in.
- **GeoLibre Desktop**: sign in the same way; the consent page opens in your system browser and returns to the app. The sign-in is kept in your system keychain, so it survives restarts. Once signed in, **Settings → Environment Variables** also lets you review and revoke your sessions.
- **Mobile apps, notebook embeds, and as a fallback everywhere**: paste a personal API token — created under Settings → API tokens at [share.geolibre.app/settings](https://share.geolibre.app/settings) — into the **Share.GeoLibre API token** field in **Settings → Environment Variables**.

### Share-readiness check

A project file is mostly references, so a project can upload cleanly and still draw nothing for the person you sent it to. When the Share dialog opens it checks the data sources the project points at and lists the ones a recipient will not be able to load, with the reason and what to do about it:

- **Uses a credential that is removed when sharing.** Tokens and API keys are stripped from the upload, so the recipient gets the URL without the secret. Make the service public, or tell them to supply their own key.
- **A browser cannot fetch this host.** The host sends no cross-origin (CORS) headers, or it did not answer. Layers like this keep working in the desktop app, which is not subject to browser CORS, but stay empty in the browser viewer.
- **The service answered not found.** A signed URL that has expired, or a file that moved.
- **Points at a private or local network address.** An intranet service only resolves for people on that network, which may be exactly who you are sharing with. A file on your machine, or a layer with no source at all, is not listed here but in a separate warning the moment the dialog opens; see [Sharing local data](#sharing-local-data) below.

The check runs in the browser, without your credentials attached, so it sees what a recipient sees. It never blocks the upload: sharing an intranet map with intranet colleagues is a normal thing to do, and the list is there to inform you, not to stop you.

### Sharing local data

GeoLibre leaves embedded GeoTIFF bytes out of projects uploaded to the share server. Recipients need a reachable URL for those rasters and for any other layers that still reference local files or query results. A layer on a private network address (`localhost`, an intranet server) may load for colleagues on the same network, so it stays in the softer readiness list above.

When the Share dialog finds such layers it lists them under **N layers will be missing from the shared map**, and the Share button reads **Share anyway**. You can still share; the map will simply not include those layers. To include them:

- **Host the data online.** Convert rasters to Cloud Optimized GeoTIFF and vectors to PMTiles or GeoParquet, put the files on a public HTTPS server such as GitHub or Hugging Face, and add them to the map by URL (**Add Data → Raster Layer** or **Vector Layer** with the URL). Tile services, WMS, ArcGIS services, and other hosted sources work as they are, as long as the host allows cross-origin requests and needs no login.
- **Let small vectors ride along.** Local vector layers added with **Add Data → Vector Layer** are embedded in the upload automatically, so they are never listed. Large vector datasets are better hosted, since every feature of an embedded layer has to be parsed when the project opens.

The dialog warns even before a share token is configured, because uploading a saved `.geolibre.json` by hand on `share.geolibre.app` drops the same layers, silently.

## Export as HTML

**Project → Export → Export as HTML...** writes the whole project to a single HTML file. The file embeds a GeoLibre viewer in an iframe, so it needs no server of your own but must be able to reach that viewer. By default this is the hosted viewer at `https://web.geolibre.app`, which needs an internet connection. A build can point at another viewer with `VITE_GEOLIBRE_VIEWER_URL` (an `https://` URL, or `http://localhost` / `http://127.0.0.1`); any other value falls back to the hosted viewer. Host it anywhere, or open it straight from disk.

## Layer styles

**Project → Export → Export Layer Styles...** writes every layer's style to one JSON file keyed by layer name. **Project → Import → Import Layer Styles...** applies such a file to the open project, restyling each layer whose name matches in one undoable step, and reports any styles that matched no layer. To apply a styles file automatically, choose it under **Default layer styles** in [Settings → Startup](settings.md#startup): each layer you add whose name matches is styled as it arrives, while layers in opened projects keep their saved styles.

## Layers files

**Project → Export → Export Layers...** writes the project's layers to a JSON file (`"type": "geolibre-layers"`) for the **Default layers** setting in [Settings → Startup](settings.md#startup), which adds them to every new project. Each layer keeps its style, labels, visibility, opacity, and folder, but the file holds only a *reference* to its data: a tile or service URL, a remote file URL, or a local file path the desktop app can re-read. Features are never embedded, so a layer whose data exists only in the project (drawn features, processing results, or a file opened in the browser) is left out, and GeoLibre lists the layers it skipped. Credentials such as API keys and tokens are removed from the exported layers, as they are when sharing a project.

## Collaborate

**Project → Collaborate...** starts or joins a live session in which several people edit the same project at once, with presence cursors, chat, and per-participant permissions. The feature is off unless the build configures a relay URL — see [Collaboration](../collaboration.md).

## Offline basemap

**Project → Offline Basemap...** pre-caches the current map view's basemap tiles so the map still draws when the device is offline. See [Troubleshooting](troubleshooting.md) if tiles are missing after a download.

## Offline data packages

**Project → Offline data package…** packages selected, supported project data layers and a user-defined coverage area into managed local storage (IndexedDB) so the project can be opened and viewed without a network connection. Basemap tile downloads remain handled by **Project → Offline Basemap…**.

### Workflow

1. Open **Project → Offline data package…** (or search for **Offline data package** in the command palette).
2. Select which supported project layers to include. Any unsupported layers in the project are listed explicitly with the reason they cannot be packaged rather than silently skipped.
3. Define the coverage area by drawing a box on the map (**Draw area**), using the current viewport (**Use view**), using the combined extent of selected layers (**Layers extent**), or entering West, South, East, and North coordinates.
4. When raster or vector tile layers are selected, choose the tile zoom range (**Min zoom** and **Max zoom**).
5. Review the **Pre-download summary**, which reports the selected layer count, coverage area in km², zoom range, and estimated package size (broken down by vector/data bytes and tile bytes).
6. Click **Create offline package**. Progress is shown live and can be cancelled at any time. Any per-layer fetch or partial tile failures are reported when packaging finishes.
7. Switch to the **Saved** tab to open a saved package offline or delete it to reclaim local storage.

### Supported and unsupported source types

| Category | Source types | Behavior |
| --- | --- | --- |
| Supported | Inline vector / GeoJSON layers (including loaded local vector files, CSV/delimited text, GPX, SQL query results, and GeoArrow-backed vector layers) | Features intersecting the chosen bounding box are bundled directly into the package (geometry-less attribute tables are kept intact). |
| Supported | Remote GeoJSON URL layers | Fetched, filtered to the chosen bounding box, and bundled as self-contained offline GeoJSON. |
| Supported | OGC API Features, WFS, and ArcGIS Feature Service layers | ArcGIS Feature Services and OGC API Features query the chosen bounding box (or snapshot loaded features when complete); WFS layers snapshot loaded features or fetch the configured WFS URL and clip features to the chosen bounding box. All are bundled as offline GeoJSON with remote endpoints stripped. |
| Supported | XYZ, WMS, WMTS, and raster tile layers | Tiles covering the bounding box and clamped zoom range are downloaded into managed local storage and served offline through the `geolibre-offline-pkg://` protocol. |
| Supported | Vector tile layers (`vector-tiles`) | TileJSON metadata (when used) and MVT tiles covering the bounding box and clamped zoom range are downloaded into managed local storage and served offline. |
| Supported | Georeferenced image overlays (`image`) | Inline `data:` images are preserved; remote HTTP(S) images are fetched and embedded as data URLs. |
| Unsupported (reported) | Live streaming layers (`streaming`), 3D Tiles / LiDAR / Gaussian Splats, Cloud Optimized GeoTIFF (`cog`) and Zarr (`zarr`), video overlays (`video`), PMTiles / MBTiles archives, dynamic DuckDB / deck.gl overlays, streamed FlatGeobuf / GeoParquet without loaded features, basemap control layers, plugin-managed external layers, and layers with `export: false` permissions | Listed explicitly under unsupported layers with the reason rather than silently dropped. |

### Privacy, fidelity, and coverage

- **Layer fidelity**: Packaged projects preserve layer names, styles, opacity, visibility, layer groups, popups, filters, attribute forms, joins, and virtual fields.
- **No credentials saved**: All credentials, API keys, tokens, passwords, and authentication headers are stripped via GeoLibre's project credential redaction pass before writing the package to local storage.
- **Coverage indication**: Opening a packaged project loads its packaged layer data locally without network requests. The basemap is not included in the data package: a saved remote basemap style still requires network access when opened, while switching to a blank basemap avoids basemap network requests. When you pan or zoom outside the package's stored coverage area (or into tiles that were not cached), GeoLibre displays a non-blocking indicator pill on the map canvas with a **Zoom to area** action to return to the packaged extent.

## Print

![The Print Layout composer, with the page settings on the left and a live preview on the right](https://assets.geolibre.app/images/geolibre-print-layout.webp)

**Project → Print Layout...** opens the layout composer, which exports the current map to PNG, PDF, or SVG. It carries an editable title and footer, an info (title) block with project metadata, a user-editable legend, an explicit map-scale input, page-size controls, a custom print extent, attribute-table and chart blocks, Atlas / map series generation (one page per feature, or a uniform series along a line), SVG export for editing in a vector editor, and Copy to Clipboard. See [Print Layout](print-layout.md) for the full guide.

## Story maps

**Project → Story Map...** opens the scroll-driven story builder. See [Story Maps](storymaps.md).

## The project format

For the full schema of `.geolibre.json`, including how layers, styles, and plugin state are serialized, see [Reference → Project Format](../project-format.md).
