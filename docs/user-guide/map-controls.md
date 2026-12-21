# Map Controls & Tools

The **Controls** menu toggles two kinds of on-map helpers: the built-in MapLibre map controls, and the component panels that add tools like Measure and Bookmark. A check mark next to an item means it is currently shown.

![The Controls menu, with map controls above and component panels and recording tools below](https://assets.geolibre.app/images/geolibre-controls-menu.webp)

## Map controls

These are the standard MapLibre controls that sit in the map corners:

| Control         | Description                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Navigation**  | The zoom in / zoom out buttons.                                                                                                            |
| **Compass**     | A north arrow that resets the bearing to north when clicked.                                                                               |
| **Fullscreen**  | Expand the map to fill the screen.                                                                                                         |
| **Geolocate**   | Center the map on your current location.                                                                                                   |
| **Globe**       | Switch between the flat map and a 3D globe projection.                                                                                     |
| **Terrain**     | Toggle terrain (3D elevation) rendering. Double-click the control to set the vertical exaggeration.                                        |
| **Scale**       | Show a scale bar, in the units set by [Scale bar units](settings.md#map-preferences).                                                      |
| **Elevation**   | Report the ground elevation under the pointer in the status bar. Off by default — see [Elevation readout](interface.md#elevation-readout). |
| **Attribution** | Show data attributions.                                                                                                                    |
| **Logos**       | Show or hide the MapLibre and provider logos.                                                                                              |

## Component tools

These are interactive panels provided by the MapLibre components plugin:

| Tool           | Description                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search**     | Search for places by name and fly to the result.                                                                                                                                                                                                                                                                          |
| **Colorbar**   | Display a continuous color scale for raster values.                                                                                                                                                                                                                                                                       |
| **Legend**     | Show a legend describing the layers on the map.                                                                                                                                                                                                                                                                           |
| **HTML**       | Display custom HTML content in an on-map panel.                                                                                                                                                                                                                                                                           |
| **Image**      | Place images from `https://` URLs on the map, such as a logo, a north arrow, or a legend, in any corner. Each image has a title bar that folds it away, and a map can hold up to 20.                                                                                                                                      |
| **Measure**    | Measure distances and areas interactively, with heading and terrain-aware 3D readouts. See [Measuring distance, area, and heading](#measuring-distance-area-and-heading).                                                                                                                                                 |
| **Bookmark**   | Save named map views and jump back to them. Bookmarks and their folders are saved in the project, so they travel with the file (bookmarks saved by older versions in this browser are copied into the first project you open that has none and saved there; the old browser copy is left in place but no longer updated). |
| **Minimap**    | Show an overview map of the current extent.                                                                                                                                                                                                                                                                               |
| **View State** | Read and edit the exact center, zoom, bearing, and pitch.                                                                                                                                                                                                                                                                 |

The **Print Layout** composer lives under the Project menu; see [Print Layout](print-layout.md).

!!! note "Control position"
Plugin-backed controls can be positioned in any map corner. For plugins that support it, set the corner from the [Plugins menu](plugins.md) (top left, top right, bottom left, or bottom right).

## Measuring distance, area, and heading

**Controls → Measure** opens a panel with three modes — **Distance** (a multi-segment line), **Area** (a polygon), and **Circle** (a radius from a center point) — plus a **Unit** picker. Click **Start**, then click the map to add points and double-click or right-click to finish; **Clear All** removes the measurements.

![The Measure panel, with its Distance, Area, and Circle modes and the exact-segment entry](https://assets.geolibre.app/images/geolibre-measure.webp)

**Exact segment** is the keyboard route to the same thing: type a length and a bearing and click **Add** to extend the measurement by a segment of exactly those dimensions, instead of clicking for it. Useful for retracing a deed description or a survey traverse.

Beyond distance and area, the panel adds further readouts:

- **Heading** — the direction of the measured line, as degrees plus a 16-point compass label (for example `310° NW`). This is a true great-circle initial bearing, not the angle the line makes on screen: on a Mercator map Washington to London _looks_ due east, while the real initial bearing is about 50°. On a path with more than two points, the heading is the overall first-to-last direction rather than one row per segment.
- **Final heading** — the bearing arriving at the far end. A great circle changes direction along its length, so this row appears only on lines long enough for the convergence to reach a degree; short measurements stay a single row.
- **Terrain (3D)** — slope-following distances when 3D terrain is enabled. This section hides itself when no elevation data is available; the heading rows do not, because a bearing is pure geometry on the measured coordinates and needs no DEM.

## Right-click quick actions

Right-clicking the map opens a context menu built around the coordinate you clicked:

| Item                                               | What it does                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| **The coordinate**                                 | Shown at the top in a monospace font; click it to copy to the clipboard. |
| **What's here?**                                   | Pull up the Wikipedia knowledge card for that place.                     |
| **Copy as GeoJSON**                                | Copy the clicked point as a GeoJSON `Feature`.                           |
| **Center map here** / **Zoom in here**             | Fly the camera to the point, optionally one zoom level closer.           |
| **Quick analysis**                                 | A submenu of one-click analyses — see below.                             |
| **View in Google Maps** / **View in Google Earth** | Open the same location in an external map.                               |

![The map's right-click menu, with the Quick analysis submenu open on its buffer, drive-time, walk-time, and viewshed presets](https://assets.geolibre.app/images/geolibre-map-context-menu.webp)

### Quick analysis from a clicked point

The **Quick analysis** submenu runs a tool on the coordinate you right-clicked, with no dialog and no need to first create a point layer:

| Action                   | Description                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Buffer … here**        | Three distance presets around the point. The presets follow your **Scale bar units** preference — 500 m / 1 km / 5 km for metric, 0.25 mi / 1 mi / 5 mi for imperial. |
| **Drive time from here** | 5-, 10-, and 15-minute drive-time isochrones.                                                                                                                         |
| **Walk time from here**  | The same contours on foot.                                                                                                                                            |
| **Viewshed from here**   | What is visible from the point, within 2 km, 5 km, or 15 km. See [Viewshed](#viewshed-from-a-clicked-point).                                                          |
| **Open in Processing…**  | Open the full [Processing](processing.md) vector dialog instead, for the parameters the presets don't expose.                                                         |

Results are added as new layers, and a banner reports progress and any failure with a link to the run's entry in Processing History.

The same **Quick analysis** submenu also appears in each vector layer's actions menu in the [Layers panel](layers.md), where it operates on the whole layer instead of a point: **Buffer all features by …**, **Centroids**, **Convex hull**, and **Bounding box**.

!!! warning "Drive and walk time call an external service"
Isochrones are computed by a Valhalla routing server — by default the public FOSSGIS instance at `valhalla1.openstreetmap.de`, so the clicked coordinate leaves your device. GeoLibre asks for consent the first time. Self-hosted deployments can point at their own server; see [Self-Hosting](../self-hosting.md).

### Viewshed from a clicked point

**Quick analysis → Viewshed from here** computes the terrain visible from the clicked point and drapes it over the map as a translucent overlay.

- **No DEM to prepare.** The elevation comes from the same public terrain tiles the map's 3D terrain control uses, fetched on demand for the square around your point. You do not have to find, download, or load a DEM first, and 3D terrain does not have to be switched on.
- **Observer height** is 1.8 m — a standing person — above the ground elevation at the clicked point.
- **Radius** is one of the three presets, from 2 km to 15 km. The underlying tool accepts anything from 100 m up to a 50 km ceiling.
- **The result is an image overlay layer** named `Viewshed (5 km)` or similar, so it gets opacity, reordering, zoom-to, and removal like any other layer, and it is saved with the project.

- **Earth curvature and refraction** are modelled by default. Each elevation is lowered by the apparent drop `d²(1 - k) / 2R` before its slope from the observer is compared, where `d` is the distance, `k` the refraction coefficient (default 0.13) and `R` the Earth radius (default 6,371 km). From a 1.8 m eye over flat ground that puts the horizon about 5.1 km away; at the 50 km ceiling the drop reaches roughly 170 m. Untick **Viewshed: Earth curvature and refraction** in the Quick analysis menu for the flat-Earth answer.
- **The curvature settings are shared with Line of sight.** The [Line of sight](#line-of-sight-between-two-points) panel edits the same switch plus the **Refraction coefficient** and **Earth radius (km)**, so both tools always agree on what is over the horizon. The settings are remembered on this device and are not saved with a project; each viewshed layer records the values it was computed with in its metadata.

!!! note "What the quick viewshed does not model"
The public terrain tiles are a global, generalized elevation model rather than a survey-grade DEM, and they know nothing about buildings or trees. For a rigorous analysis against your own DEM and your own station points, use the **Viewshed** tool under [Processing → Whitebox Toolbox](processing.md#whitebox-toolbox), which this quick action deliberately does not replace.

### Line of sight between two points

**Quick analysis → Line of sight from here** opens a panel that draws the sight line from the clicked observer to a second clicked target, split into visible and obstructed stretches, with the first obstruction, the highest point, and an elevation profile. **Observer height (m)** and **Target height (m)** set the eye and the target top above the ground. With **Earth curvature and refraction** ticked, the panel also shows the **Refraction coefficient** (default 0.13; 0 is no refraction, around 0.25 is common for microwave radio) and the **Earth radius (km)**. These are the same settings the viewshed uses.

## Camera, overlay, and recording tools

The Controls menu also carries tools that move the camera, drape live data over the map, or capture what you see:

| Tool                    | Description                                                                                                                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sun**                 | Simulate the sun's position and the day/night terminator for any date and time.                                                                                                                                                                             |
| **Weather**             | Overlay near-realtime **Clouds** (NASA satellite imagery, animated day by day) and **Precipitation** (RainViewer radar, animated over roughly the last two hours).                                                                                          |
| **Gridlines**           | Draw a coordinate grid with edge labels, including a UTM easting/northing mode and an MGRS/USNG mode (grid zones with the Norway and Svalbard exceptions, lettered 100 km squares, then 10 km and 1 km lines as you zoom in).                               |
| **Spinning Globe**      | Slowly rotate the globe, optionally bounded to a region.                                                                                                                                                                                                    |
| **Route Animation**     | Animate a marker along a line layer with play/pause, speed, a trail, and camera follow. The marker can be an arrow, a point, or a 3D aircraft (drone, plane, helicopter, or your own .glb or .gltf model link) with its own Size and Bank in turns options. |
| **Flight Simulator**    | Fly over terrain and 3D layers with continuous keyboard controls.                                                                                                                                                                                           |
| **Atmospheric Effects** | Render a deep-space backdrop, starfield, comets, and an atmospheric halo at low zoom.                                                                                                                                                                       |
| **Directions**          | Click the map to add waypoints and get a route. Waypoints are sent to the public OSRM demo server.                                                                                                                                                          |
| **Reverse Geocode**     | Click the map to look up an address at those coordinates through the configured [geocoding provider](data-integrations.md#geocoding).                                                                                                                       |
| **Record Map Tour...**  | Capture an animated keyframe tour to video, with per-keyframe recapture, hold and transition durations, and a saveable tour setup.                                                                                                                          |
| **Record Video...**     | Record the map canvas, or a drawn bounding box, to a video file, optionally burning in on-map HTML, legend, and colorbar panels.                                                                                                                            |

!!! warning "Some tools call external services"
Directions and Reverse Geocode send your coordinates to a third-party service — the OSRM demo server and your configured geocoding provider. Weather fetches overlay imagery from NASA and RainViewer. The rest of the table runs locally against tiles the map already fetches.

In Route Animation, choose **3D aircraft** in the Marker list to fly a model along the route. Pick **Drone**, **Plane**, **Helicopter**, or **Custom**. The **Size** slider scales the built-in aircraft from a quarter to four times their real size. For a custom model it multiplies the model's own size (from 0.01× to 100×), and glTF models are usually authored in meters. **Bank in turns** leans the aircraft into corners. For **Custom**, paste a link to a `.glb` or `.gltf` file that starts with `https://`, `http://` (desktop app only; the browser build's CSP allows `https:`, `data:`, and `blob:`), `data:`, or `blob:`. Built-in aircraft face along the route; a custom model should face +Z (glTF forward), otherwise pick its nose direction under **Nose direction**. Until a usable link is entered, or if the file fails to load, the drone is shown instead.

To plan a flight, press **Plan flight** in Route Animation, then click the map to set A, B and any stops, anywhere on Earth. Choose **Above ground** or **Fixed altitude**, set the height, and add stretches under **Height by distance** to fly one height for the first kilometers and another after that. Climbs and descents between stretches are smooth, and the **Transition distance** sets how long each one takes. The take-off and landing distances ease the aircraft off and onto the ground. **Undo last point** removes the most recent click, and **Clear** deletes the whole plan and its layer. Planning clicks are ignored while Identify, selection, or GeoEditor is active, so turn them off first; the panel says so while you are planning. Whichever you choose, the path keeps at least 30 m above the ground, so a fixed altitude lower than a ridge climbs over it. When the map has terrain, heights above ground follow it, and they update by themselves when the terrain finishes loading; without terrain they are measured from sea level. A plan that crosses the 180° line is drawn the short way. Then press Play. Choosing a drone, plane, or helicopter sets a matching speed unless you have set the speed yourself, and so does switching the marker to **3D aircraft**.

## Annotations and the Elements panel

The annotation tools draw on top of the map: **Text**, **Arrow**, **Rectangle highlight**, **Ellipse highlight**, **Freehand highlight**, **Pin marker**, **Sticky note**, and **Placed image**. Each has a color, and the stroked shapes (Arrow, Rectangle, Ellipse, and Freehand) also honor the line width. You can delete the last annotation or clear them all. Use the chevron at the top of the toolbar to collapse the tools when you need more room for controls beneath them.

Annotations are saved with the project, and the **Elements** panel lists them so you can find and manage each one instead of hunting for it on the canvas. Most elements are anchored **At Point** — a geographic coordinate they move with. **Placed image** additionally offers **Pinned to Extent**, which stretches it across a bounding box so it scales with the view.

## Review comments

Comments are anchored notes for review and feedback, kept separate from annotations because they are a conversation rather than map decoration.

- Activate the comment tool from the **Comments** panel on the right sidebar, or by pressing `C`, then click the map to drop a pin and write the note. Pressing `C` again turns the tool back off. GeoLibre asks for your name once and remembers it.
- Each pin opens a thread you can reply to, resolve, reopen, or delete.
- Filter the panel by **Open**, **Resolved**, or **All**. Resolved pins are hidden from the map while the Open filter is active.
- In a live [collaboration](../collaboration.md) session, adding, replying, resolving, and deleting all sync to the other participants.

Comments are stored in the `.geolibre.json` file, so they travel with a shared or saved project even when no session is running.

## GPS tracking

**Controls → GPS Tracking...** follows a live position on the map, records a track log, and can digitize new features straight from the feed. Pick one of two entries under **Position source**:

- **This device** — the browser or OS geolocation API. This is the default and needs no extra hardware.
- **NMEA receiver (serial, Bluetooth, or TCP)**: an external GPS/GNSS receiver, for survey-grade or high-rate positions. In a Chromium browser, choose a baud rate and use **Connect serial** or **Connect Bluetooth**; in the packaged desktop and mobile apps, connect natively over Bluetooth or **TCP (network)** (including `gpsd`). Once connected, the dialog reports the device name and a running count of parsed sentences and fixes.

!!! note "NMEA in browsers vs packaged apps"
In the web build, reading a receiver uses the Web Serial and Web Bluetooth APIs, which Chromium browsers such as Chrome and Edge provide but Firefox and Safari do not. Most Bluetooth GPS receivers speak _classic_ Bluetooth rather than Bluetooth Low Energy: pair those in your operating system's settings and they appear here as a serial port. Use **Connect Bluetooth** only for Bluetooth Low Energy receivers. Raw TCP sockets are not available in browsers.

In the Android app the receiver is read natively with no Chromium requirement: pick a paired receiver (classic SPP or paired BLE) from **Paired receiver**, press **Scan for BLE receivers** for unpaired BLE receivers (Nordic UART, u-blox SPS, HM-10), or connect over **TCP (network)**. Android Bluetooth receivers (both SPP and BLE) can also receive RTK corrections from an NTRIP caster; see [RTK corrections](field-collection.md#rtk-corrections-ntrip). Desktop builds (outside the Mac App Store) also support native BLE scanning, and all desktop and mobile apps support **TCP (network)** streams.

Start GPS to follow your position, record a track log and save it as a layer or export it as GPX or GeoJSON, and capture points where you stand. **Controls → Field Collection...** is the related tool for capturing point, line, and polygon observations against a custom form. See [GPS Tracking & Field Collection](field-collection.md) for both.

## Map navigation basics

- **Pan**: drag the map, or use the arrow keys while the map has focus.
- **Zoom**: scroll wheel, pinch, the navigation control, or the `+` / `-` keys.
- **Rotate**: hold the right mouse button and drag, use the compass, or `Shift` + `←` / `→`.
- **Tilt**: hold `Ctrl`/`Cmd` and drag to tilt the map into a perspective view, or `Shift` + `↑` / `↓`.
- **Reset the view**: press `N` for north up, `U` for a top-down view, or `R` to reset both pitch and bearing. See [the interface guide](interface.md#command-palette-and-keyboard-shortcuts) for the full shortcut list.
