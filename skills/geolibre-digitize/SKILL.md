---
name: geolibre-digitize
description: Digitize map features (buildings, roads, land use, points) from satellite or aerial imagery by tracing them live in GeoLibre's Geo Editor, in a visible browser the user can watch and take over. Use for requests to digitize, trace or map the buildings or roads of a place, OSM-style mapping from a basemap, or a demo or recording of AI-assisted digitizing.
argument-hint: "[what and where, e.g. 'buildings and roads around 35.9606,-83.9207']"
---

# Digitize features from imagery in GeoLibre

You are the digitizer. You **look** at a frame of imagery, decide each
feature's vertices in page pixels, and the driver script **traces** them with
real mouse input in GeoLibre's Geo Editor: it clicks the tool, places each
vertex, types the tags into the Feature properties form and saves. A viewer
watches a labelled cursor do what a human mapper does in iD or JOSM, and can
grab the mouse at any time.

Request: **$ARGUMENTS**

Below, `digitize` stands for the driver in this skill's own directory; write
it out on every call:

```bash
node <this skill's directory>/scripts/digitize.mjs <command> [options]
```

Every command prints one JSON object (`ok`, then results or `error`). Session
state persists between calls, so later commands need no flags to find the
browser. Requires Linux or macOS, Node 20+ and `playwright-cli` on PATH
(`npm install -g @playwright/cli@latest`).

The driver works the app from outside, as an embedding page would: camera and
data go through GeoLibre's `?embed=1` command bridge, and every edit is a real
click on the Geo Editor toolbar.

## 1. Scope

Settle the area (a center or a bbox), the feature classes, and their tags
(OSM keys: `building=house`, `highway=residential`, `landuse=…`,
`natural=tree`). A place name becomes coordinates through Nominatim. Put the
name in a file with the Write tool, so the shell never parses it:

```bash
curl -s -G -A geolibre-digitize --data-urlencode q@place.txt -d format=jsonv2 -d limit=1 https://nominatim.openstreetmap.org/search
```

## 2. Open the session

```bash
digitize open --center <lng,lat> --zoom 19 --dir <output folder>
```

A headed browser opens on `web.geolibre.app` with Esri World Imagery, the Geo
Editor toolbar, and a tag form holding `building`, `highway`, `landuse`,
`natural`, `waterway`, `amenity`, `name`. Tags are typed into that form;
`draw` adds a field for any other key it meets. `--fields` sets the form up
front, as `name:geometry` pairs with geometry `polygon`, `line`, `point` or
`all`: `--fields building:polygon,highway:line,surface:line,name:all`. With
keyed imagery the form is fixed at `open` (the reply carries `fixedFields`),
so name every key up front, with `all` for a key that tags more than one
geometry. Pass a keyed URL from an environment variable
(`--imagery "$TILES_URL"`), so the key stays out of the transcript; `open`
keeps the URL out of its own replies.

Pick the zoom from the feature size: buildings at 0.10–0.15 m/px (zoom ≈ 19
at mid latitudes, a house spans 100–200 px), roads and land use at 0.3–0.6
m/px (zoom ≈ 17). Every reply carries `metersPerPixel`.

For an area larger than one view, tile it. Frames overlap, so each building
falls whole inside at least one:

```bash
digitize frames --bbox <west,south,east,north>     # numbered frame centers
digitize goto --frame 1
```

## 3. Trace each frame

Repeat for every frame:

1. **Look.** `digitize look`, then Read the `image`. Image pixels are page pixels:
   a crosshair marks every 100 px and the edge labels name them. The dashed
   yellow box is the **safe rect**, the only area a click can reach. Features
   already traced carry yellow `#id` labels.
2. **Trace.** Write a features file and run `digitize draw <file.json>`. Trace every
   feature of the requested classes that lies whole inside the safe rect and
   has no label yet.
3. **Verify.** `digitize look --no-grid`, Read it, and compare every new outline with
   the imagery under its translucent fill. Fix each miss by tracing it again
   with `"replace": "#id"`.

A frame is done when every requested feature whole inside the safe rect has
exactly one outline, and each outline's edges sit on the roof or road edges
in the verify image. Then `digitize goto --frame <next>` (or `--by 0.8,0` to step
80% of a view right; `--by 0,0.8` down).

Features file:

```json
[
  {
    "type": "polygon",
    "tags": { "building": "house" },
    "px": [
      [622, 125],
      [716, 125],
      [716, 250],
      [578, 250],
      [578, 190],
      [622, 190]
    ]
  },
  {
    "type": "line",
    "tags": { "highway": "residential", "name": "Elm St" },
    "px": [
      [462, 54],
      [462, 765]
    ]
  },
  { "type": "point", "tags": { "natural": "tree" }, "px": [930, 236] },
  {
    "type": "polygon",
    "replace": "#19",
    "tags": { "building": "house" },
    "px": [
      [880, 128],
      [1075, 128],
      [1075, 185],
      [985, 185],
      [985, 250],
      [880, 250]
    ]
  }
]
```

`px` is in the pixels of the **latest** look. Polygons close themselves.
Building polygons are squared to right angles around their own dominant
direction (`"square": false` keeps the raw corners; `true` squares any polygon).
`replace` selects the old outline, deletes it with the toolbar, then traces the
new one.

### Reading the imagery

- **Roof, not lot.** Driveways, patios and bare yards share a roof's colour.
  A parked car, a lawn, or a pool inside an outline means that part is ground.
  Ridge lines, a shadow along one side, and a crisp eave mark the roof.
- **Corner by corner.** Most houses are L- or T-shaped: give every corner.
  For a rotated building, place the corners where they are; squaring keeps
  the rotation.
- **Hidden corners.** Where a tree covers a corner, extend the two visible
  edges to where they meet.
- **Tall buildings lean.** Trace the roofline, then shift the same shape onto
  the building's base.
- **Roads are centerlines.** Put a vertex on both roads at each junction, at
  the same pixel, so they share a node. A road leaving the safe rect ends at
  its edge; in the next frame start from that endpoint's `px` in the look
  reply's `features`, and it snaps on.

## 4. Export and hand over

```bash
digitize export --osm --project      # digitized.geojson, .osm (JOSM), .geolibre.json
```

Report the counts by type, the file paths, and what you left untraced
(occluded, ambiguous, cut by the area edge). Leave the browser open: the
result lives in the editable **Sketches** layer and the user can keep working
with the same toolbar. `digitize close` when they are done.

The output is a draft for human review. Esri permits OpenStreetMap tracing
from World Imagery (<https://wiki.openstreetmap.org/wiki/Esri>), and the
`.osm` file is marked `upload="false"`: a person
validates it in JOSM or iD before anything reaches OSM.

## Commands

| Command                                                                      | Purpose                                                                                                                                                                       |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open --center lng,lat [--zoom 19] [--dir D] [--headless] [--size 1440x900]` | Start the session. `--app http://localhost:5173` targets a local GeoLibre; `--imagery <XYZ template or COG URL>` swaps the imagery; `--fields`, `--snap <px>` tune the editor |
| `look [--no-grid] [--name N]`                                                | Capture the view to `frames/`; reply lists the view, the safe rect, and in-view features with their `px`                                                                      |
| `draw <file.json> [--speed 2] [--fast] [--caption Refining]`                 | Trace features. `--fast` fills the tag form at once instead of typing it                                                                                                      |
| `goto --frame N` \| `--center lng,lat` \| `--by fx,fy` `[--zoom Z]`          | Move the map (animated)                                                                                                                                                       |
| `frames --bbox w,s,e,n [--zoom Z] [--overlap 0.2]`                           | Plan overlapping frames over an area                                                                                                                                          |
| `delete <id>…` · `tag <id> key=value…` · `list`                              | Select a traced feature in view and delete or retag it; list them all (`19`, `#19` and `feature-19` are the same id)                                                          |
| `caption <text>`                                                             | Set the on-map caption shown to the viewer                                                                                                                                    |
| `record start [--out file.webm]` · `record stop`                             | Record the session to video                                                                                                                                                   |
| `export [--out file.geojson] [--osm] [--project]` · `status` · `close`       | Write results, inspect, end                                                                                                                                                   |

Tracing takes about 3 s per feature; a `draw` of 10 features runs ~35 s.

## When something refuses

- **"the map moved or was resized since the last look"**: someone panned,
  zoomed or resized the window. Run `look` again and re-read the pixels from
  the new image.
- **"vertex … is outside the safe rect"**: the point lies under the toolbar, a
  panel or the map's edge strip. Reach it from a neighbouring frame.
- **"… reaches outside the safe rect, so it could not be restored"**: a
  `replace` starts only when the old outline lies whole inside the safe rect.
  `goto` until it does, zooming out with `goto --zoom` if it is too long.
- **"there is no … to replace"**: the id is stale, often because a failed
  replace redrew it under a new one. `look` again for the current ids.
- **"… was left alone"**: the Select click did not land on that feature (the
  map moved, or another sketch took the click). `look`, then retry.
- **"the tag form … cannot grow mid-session with this imagery"**: the imagery
  URL carries a key (`open` said so in `fixedFields`). Draw again without the
  named keys, and give each omitted `key=value` in your report beside its
  feature's `id` in the exported GeoJSON. A session cannot be reopened with
  its sketches, so set `--fields` before tracing.
- **"session … is open with N sketches"**: `open` would close that browser
  and lose them. `export` first and pass `--force`, or use `--session`. In a
  folder that already holds an export, the new session writes
  `digitized-2.geojson`, and so on.
- **"session … is open but did not answer"**: its sketches cannot be exported
  until it answers. Leave it open for the user and work under `--session
  <another name>`; `--force` only once the user gives those sketches up.
- **"no pixel of … is both inside the safe rect and clear of other features"**:
  `delete`, `tag` and `replace` click the feature at a spot no other sketch
  shares. `goto` it, or zoom in with `goto --zoom` until one exists.
- **"… which it was replacing, was redrawn as …"**: the new outline did not
  finish, so the old one was traced again under a new id. Fix the `px` and
  `replace` that id. The editor's Undo does not bring back a deleted sketch, so
  a reply that ends in `redraw from {…}` holds the only copy: draw it.
- **`look` replies `straightened`**: someone rotated or tilted the map. It was
  put back north-up, which the pixel grid needs.
- **Solid fills that hide the imagery while a tool is armed**: the GeoLibre
  build is 3.13.0 or older. Use `web.geolibre.app` or a newer build.
- **Tiles reading "Map data not yet available"**: the imagery has no data at
  that depth. `open` probes Esri's limit itself (`imageryMaxZoom`); for custom
  imagery pass `--imagery-maxzoom <z>`.
- **"addCogLayer: Failed to fetch"**: the COG's host sends no CORS headers
  (GitHub release assets do not). Use a host that does, such as S3.
- **No desktop display**: on Linux `open` borrows the display of the running
  desktop session, reading `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY` and
  `XDG_RUNTIME_DIR` from the desktop shell's process; with none it says so.
  `--headless` works without a window.
- **Another GeoLibre session open**: `--session <name>` (or `DIGITIZE_SESSION`)
  on every command runs a second, independent browser.
