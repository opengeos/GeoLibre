# Data Integrations

Beyond the [Add Data](adding-data.md) menu, GeoLibre connects to several hosted catalogs and imagery providers through dedicated panels and plugins. This page is a map of what is available and where to find it.

![Planetary Computer panel](https://assets.geolibre.app/images/geolibre-planetary-computer.webp)

## Cloud catalogs

| Integration | Where | What it does |
| --- | --- | --- |
| **Planetary Computer** | Processing menu | Search Microsoft Planetary Computer (Sentinel, Landsat, NAIP, DEMs, and more) and add scenes or date-range mosaics. See [Planetary Computer](#planetary-computer). |
| **Earth Engine** | Processing menu | Browse and load Google Earth Engine datasets after authenticating. |
| **Overture Maps** | Plugins menu | Load Overture Maps data themes (such as buildings, places, and transportation). |
| **STAC** | Add Data menu | Search any STAC catalog and add matching raster items. See [Adding Data](adding-data.md#web-services). |

!!! note "Credentials"
    Earth Engine requires authentication, and some providers expect an API key or token. Set these in **Settings → Environment Variables**. See [Settings & Preferences](settings.md).

## Planetary Computer

**Processing → Planetary Computer** opens a panel on the map for the
[Microsoft Planetary Computer](https://planetarycomputer.microsoft.com) catalog.
No account or key is needed. The panel draws through the MapLibre renderer, so
the menu item is disabled on the Mapbox, ArcGIS, and Cesium engines.

1. Pick a collection (the search box filters by title, id, and keyword).
2. Set the search area (draw a box, or use the map view), a date range, and for
   optical collections a maximum cloud cover.
3. Choose **Search Items** to list individual scenes, or **Add Mosaic** to
   composite every matching scene into one seamless layer, for example a
   low-cloud Sentinel-2 summer composite.

Each layer is drawn with a **visualization preset**. Sentinel-2 and Landsat ship
true color, false color, and spectral indices (NDVI, NDWI, NBR, and for
Sentinel-2 NDBI); NAIP has RGB, color infrared, and NDVI; the Copernicus DEMs
have elevation and hillshade. On the panel's **Layers** tab, the sliders button
on a layer opens its style: switch preset, or set a colormap, a rescale range,
and a band-math expression such as `(B08-B04)/(B08+B04)`, then **Apply Style**.

What else you can do with a result:

| Action | Where | What it does |
| --- | --- | --- |
| **Identify** | The Identify tool, or the crosshair on a panel layer | Reads the layer's band values (or the value of its expression) at the click, and names the scene they came from. Works on mosaics. |
| **Show colorbar** | Panel → Layers → a layer's style | Adds a colorbar for the layer's colormap and rescale range through [Controls → Colorbar](interface.md). |
| **Animate in Time slider** | Search results | Turns the results into a dated stack in the Time slider, one scene per date, drawn with the preset chosen in the search form. With the stack loaded, **Pixel time series** charts a clicked pixel through every date. |
| **Clip GeoTIFF** / **Add clip to map** | A scene's detail view | Clips the scene to the drawn box (or the map view) as a GeoTIFF of raw band values. **Clip GeoTIFF** downloads the file; **Add clip to map** loads it as a raster layer, ready for Identify, restyling, and the [raster tools](processing.md). |
| **Browse in STAC catalogs** | Search form | Opens the collection in the [STAC catalogs](adding-data.md#web-services) panel, which adds the assets a raster tiler cannot draw: COPC point clouds (3DEP LiDAR), GeoParquet (building footprints), and Zarr (ERA5, Daymet). |

Layers are saved with the project and rebuilt when it is reopened, including
mosaics and the Time slider stack. The [AI Assistant](ai-assistant.md) adds the
same kind of layer, so a scene it loads appears in the panel and can be restyled
there. From Python, `Map.add_planetary_computer` writes one into a project
([Python API](../python.md)); so does the MCP server's
`add_planetary_computer_layer` tool ([MCP server](../mcp.md)).

## Self-hosted catalogs

| Integration | Where | What it does |
| --- | --- | --- |
| **GeoLens** | Plugins menu | Connect to a self-hosted [GeoLens](https://getgeolens.com) catalog, search its datasets, and add them as signed vector tiles, OGC API Features GeoJSON, or server-rendered raster tiles. |

GeoLens is an open-source spatial catalog (FastAPI + PostGIS) that you run on
your own infrastructure, which makes it the recommended way to keep private data
private while still working with it in GeoLibre. In the plugin panel, enter your
server's base URL (for example `https://maps.example.org`) and, for private
datasets, a GeoLens API key. Each result links back to its metadata page, vector
tile tokens are refreshed automatically before they expire, and a dataset loaded
as GeoJSON can be edited and written back to GeoLens feature by feature when the
server allows it.

The API key is kept in memory for the session only: it is never written to the
project file or to browser storage, so a saved project records just the server
URL and dataset id. Layers from public datasets restore automatically; layers
from private ones stay blank until the recipient reconnects with their own key.

See [Self-Hosting & Private Data](../self-hosting.md) for the full deployment
guide, including how to serve GeoLibre and GeoLens from one origin behind a
single sign-on layer.

## Web Services

The **Web Services** submenu of the [Plugins menu](plugins.md) bundles more than thirty catalog and service browsers, from the United States federal sources below to general-purpose STAC, ArcGIS Hub, Source Cooperative, and Hugging Face browsers. All of them are documented on the **[Web Services](web-services.md)** page.

| Service | Data |
| --- | --- |
| **FEMA NFHL** | National Flood Hazard Layer (NFHL) flood data. |
| **NASA Earthdata** | NASA satellite and Earth science imagery. |
| **EPA EnviroAtlas** | Environmental and ecosystem data. |
| **USGS National Map** | The National Map topographic and geographic layers. |
| **USGS NLDI** | Flowline tracing, hydrolocation, basins, and network navigation. See [USGS NLDI workflows](usgs-nldi.md). |

## Imagery and street-level

| Integration | Where | What it does |
| --- | --- | --- |
| **Historical Imagery** | Plugins menu | Browse historical Esri World Imagery snapshots. |
| **Vantor Open Data** | Plugins → Web Services | Search disaster-event satellite imagery, filter pre/post-event scenes by map extent, visualize Cloud-Optimized GeoTIFFs, and download selected scenes. |
| **Planet Open Data** | Plugins → Web Services | Browse Planet Labs PBC disaster data releases through the STAC Catalogs interface, with the public disaster catalog selected by default. |
| **Street View** | Plugins menu | View Google Street View or Mapillary street-level imagery at a clicked point. Needs provider credentials (see [Getting Started](../getting-started.md#optional-imagery-credentials)). |
| **Mapillary** | Plugins menu | Browse Mapillary street-level imagery in its own viewer. Needs a Mapillary access token (see [Getting Started](../getting-started.md#optional-imagery-credentials)). |

## Time series and comparison

| Plugin | What it does |
| --- | --- |
| **Time Slider** | Animate time series raster and vector data (COG, XYZ/WMTS, WMS-Time, and time-filtered GeoJSON) through a docked timeline. |
| **Layer Swipe** | Compare two layers side by side with a swipe handle. |

## AI analysis

| Plugin | What it does |
| --- | --- |
| **GeoAgent** | AI-assisted geospatial analysis. |

The plugins under **Imagery and street-level**, **Time series and comparison**, and **AI analysis** are activated from the [Plugins menu](plugins.md) (the integrations further up this page are reached from the Processing and Add Data menus instead). Most of them, like the Web Services panels, open docked beside the Layers panel; only **Street View** and **Mapillary** place a control on the map, so only they offer a position choice in their Plugins submenu.

## Geocoding

GeoLibre can turn addresses into points and points into addresses. Both run through a selectable provider; the public [Nominatim](https://nominatim.openstreetmap.org/) service is the default and needs no key.

| Tool | Where | What it does |
| --- | --- | --- |
| **Geocode Addresses** | Processing → GeoLibre Toolbox | Pick a CSV with an address column and geocode each row into a point layer. Each matched row keeps its original columns plus `geocode_lat`, `geocode_lon`, `geocode_display_name`, and `geocode_importance` (a match score). A per-run provider picker lets you switch backend for that batch. |
| **Delimited Text Layer → Addresses** | Add Data | Geocode a CSV/TSV at import time instead of a separate step: choose "Addresses" as the import mode, pick one or more columns to concatenate into the address (e.g. street, city, state), and each row is geocoded through the project's configured provider. Matched rows become points; rows with no match are kept (not dropped) with `geocode_status: "unmatched"` so they stay visible and fixable in the attribute table. The layer cannot be refreshed from its source. |
| **Reverse Geocode** | Controls menu | A toggle. While on, click anywhere on the map to look up the address at that point, shown in a popup with a copy button. The popup follows the app's light or dark theme. |

All three send coordinates or addresses to a third-party service, so the first time you enable Reverse Geocode (and whenever you run a batch, including at CSV import time) your data leaves your device for those requests. Reverse Geocode shows a one-time notice before it is first enabled.

### Providers

Choose a backend in **Settings → Geocoding**. The provider selection, optional endpoint overrides, and contact email are saved with the project.

| Provider | API key | Notes |
| --- | --- | --- |
| **Nominatim (OpenStreetMap)** | No | Default. Public endpoint is paced and row-capped (see below); point it at a self-hosted instance to relax both. |
| **CartoCiudad (IGN España)** | No | Official Spanish national geocoder (IGN/CNIG). Free public API, no key required. |
| **Pelias** | Optional | Hosted [geocode.earth](https://geocode.earth/) needs a key; a self-hosted Pelias does not. |
| **ArcGIS World Geocoder** | Yes | Esri token / API key. |
| **ArcGIS GeocodeServer (organization)** | No | Your organization's own locators. See [Organization locators](#organization-locators). |
| **Mapbox** | Yes | Mapbox access token (`pk.…`). |
| **[Mapricot](https://mapricot.com/)** | Yes | Capped server key (`mapricot_sk_…`) on desktop or origin-restricted browser key (`mapricot_pk_…`) on web. Endpoint overrides do not apply. If you publish results, include the [data credits](https://mapricot.com/docs/attribution/) their sources require. |
| **Google** | Yes | Google Maps Geocoding API key. Google does not officially allow browser cross-origin requests to this API, so a same-origin proxy may be required. |
| **Tianditu (天地图)** | Yes | China's national mapping service (CGCS2000 datum, aligned with WGS 84). Requires a Tianditu developer API key (`tk`); use a browser-type key on web or a server-type key on desktop. If browser cross-origin requests are restricted in your deployment, point the endpoints at a same-origin proxy. |

GeoLibre normally stores geocoding keys in the desktop system keychain or in the web app's browser local storage. The same provider key can be used by projects on that device or in that browser. If local credential storage is unavailable and GeoLibre offers to keep credentials in a saved project file, choose **Strip credentials** to keep API keys out of the file.

### Organization locators

Cities, counties and utilities often publish their own ArcGIS GeocodeServer locators: address locators built from local address points, parcel locators that find a parcel or folio number, asset locators that find a hydrant or valve ID. Choose **ArcGIS GeocodeServer (organization)** in **Settings → Geocoding** to use them with the same search box, Geocode Addresses, address import and Reverse Geocode as any other provider.

- **Add** a locator for each service, give it a name, and paste its GeocodeServer URL (`https://gis.example.org/server/rest/services/Locators/Parcels/GeocodeServer`). An operation URL (`.../GeocodeServer/findAddressCandidates`) works too; GeoLibre keeps the base URL and drops any query string, so a token pasted with the URL is never saved. With more than one locator, **Active locator** picks the one in use.
- **Check service** reads the locator's metadata and shows its published input and whether it supports reverse geocoding and suggestions. Searches go to the locator's single-line field, or to its only input field when it publishes just one (an asset ID locator, for example). The locator decides how a search is matched and ranked.
- **Search field and structured fields.** When a locator publishes several inputs, you can pick a single published field (such as a parcel or asset ID) in **Settings → Geocoding** for one-box search, or use all published fields together. Any locator with multiple `addressFields` adds a structured-fields button to the Layers panel search box for field-by-field queries, and **Geocode Addresses** can map CSV columns directly to each published field (defaulting to structured mapping automatically when a locator has no single-line field). The single-field choice is saved with the locator and falls back to the default if the service stops publishing that field.
- **Suggestions.** A locator that advertises `suggest` offers completions in the search box as you type, through its single-line field. Picking one looks up exactly that place (with the suggestion's `magicKey`). A locator without suggestions, or searched through a structured field, searches as before.
- **Result fields.** The locator's own result fields (parcel or asset identifiers, address type and so on) are kept with each match. In **Geocode Addresses**, check **Add the locator's result fields** to add them to each geocoded row as `geocode_attr_*` columns; it is off by default because a locator can return dozens of fields.
- A locator without reverse geocoding still searches; Reverse Geocode then says the locator does not support it instead of showing an address.
- Results are requested in WGS 84 (`outSR=4326`). Many organization locators work in a projected system such as State Plane; if a service returns coordinates in a system GeoLibre cannot convert (anything other than WGS 84 or Web Mercator), the search reports an error rather than placing the result in the wrong spot.
- Errors the service reports, such as an invalid token or missing permission, are shown as errors rather than as "no results".

**Secured locators.** A public locator needs no key. For a secured locator on ArcGIS Enterprise, enter the **Portal URL** it is federated with and sign in to that portal (Add Data → ArcGIS Layer with **Sign in with ArcGIS**, or Plugins → Web Services → ArcGIS Portal). GeoLibre then sends that portal's access token with the locator's requests, renewing it the same way as for ArcGIS layers; signing out stops it. The token is only sent when the locator is on the portal's own host, or on an ArcGIS Server whose `rest/info` names that portal as its owner (a federated server) **and** that you have checked with **Check service** while signed in to the portal, then saved Settings, on this device. That is your approval to send that portal's sign-in to that server; cancelling Settings grants nothing, and a server's own claim to be federated is not enough, so a shared project cannot route your token to a new server on its own. Requests that carry the token always go to the locator's own URL (endpoint overrides do not apply to this provider) and do not follow redirects. A standalone ArcGIS Server, or one federated with another portal, never receives it, and **Check service** says so.

**Reviewing approvals.** Settings → Geocoding lists, under **Servers allowed to receive a portal sign-in**, every server this device has approved. **Revoke** removes an approval at once: the portal's sign-in is no longer sent to that server until a locator on it is checked while signed in and Settings is saved again.

Locator names, URLs, portal URLs, chosen search fields and capabilities are saved with the project. Tokens never are. In the web build the locator's server must allow browser requests from GeoLibre's origin (CORS); most ArcGIS Server sites do. The desktop app also sends organization locator requests through the webview, so the same applies there: its native HTTP client is limited to a fixed list of built-in provider hosts, and opening it to any organization's host would remove that safeguard.

### Usage policy and limits

Requests to the public Nominatim endpoint are paced to one per second and a single batch run is capped at 1000 rows, in line with the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/). Browsers cannot set a `User-Agent`, so the app identifies itself through the page `Referer` and the optional `email` parameter.

The public CartoCiudad endpoint is paced to roughly five requests per second and is not row-capped. IGN publishes no rate limit, so this is a courtesy default rather than their policy: it keeps a large batch from bursting at a free public service without borrowing Nominatim's much stricter numbers.

Self-hosted Nominatim (including same-origin root-relative proxy endpoints) and the keyed providers (Mapbox, Mapricot, ArcGIS, Google, Tianditu, hosted Pelias) are not paced or capped by GeoLibre; their own quotas apply. Because root-relative proxy endpoints skip client-side Nominatim pacing and row caps, configure them to target a self-hosted geocoder or enforce upstream rate limits in the proxy rather than forwarding unpaced traffic to public `nominatim.openstreetmap.org`.

When a provider refuses a request during a batch (Geocode Addresses, or geocoding while adding delimited text) with HTTP 429 (too many requests) or 503 (unavailable), GeoLibre waits and sends that row again rather than recording it as a miss. It waits as long as the provider's `Retry-After` header asks, but never less than the usual pause between requests. Without one, it waits about 2, 4, 8 and then 16 seconds. The log says when it is waiting and for how long. If the provider still refuses after four retries, or asks for a wait longer than a minute, the batch stops instead of sending the rest of the rows into the same refusal. The rows matched so far are kept, and the log says how many were not sent. When adding delimited text, the rows not sent are added without a location, the same as rows with no match, and a notification says how many. In the web build a cross-origin provider has to expose `Retry-After` for the browser to read it; otherwise the fixed waits apply.

### Configuring with environment variables

Use **Settings → Geocoding** to configure Mapricot or any other provider consistently across Place Search, Geocode Addresses, address import, and Reverse Geocode. Geocode Addresses also offers a per-run provider choice.

The variables below are advanced overrides for Reverse Geocode in the app shell, not shared configuration for the other geocoding tools. Enabled entries in **Settings → Environment** take precedence over the Geocoding settings for Reverse Geocode. The Geocoding settings in turn override build-time or deployment environment values, including the default Nominatim selection. Place Search, address import, and Geocode Addresses do not read these overrides; setting only a provider or key in Environment does not configure those tools, even when that provider is selected for a batch.

To avoid sending queries to a different provider than intended, leave geocoder-specific Environment overrides unset when configuring Mapricot in Geocoding settings. Do not rely on build-time Vite variables alone to select a geocoder.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_GEOCODER_PROVIDER` | `nominatim` | Provider id: `nominatim`, `cartociudad`, `tianditu`, `pelias`, `arcgis`, `arcgis-locator`, `mapbox`, `mapricot`, `google`, or `none` (offline). |
| `VITE_GEOCODER_LOCAL_ONLY` | unset | Set to `1` to restrict geocoder requests to loopback HTTP(S) origins or (for Nominatim endpoints in web/Docker deployments) same-origin root-relative proxy paths, with redirects disabled. |
| `VITE_GEOCODER_API_KEY` | unset | API key / access token for the selected provider. |
| `VITE_GEOCODER_ENDPOINT` | provider default | Forward (address to point) search endpoint override. |
| `VITE_GEOCODER_REVERSE_ENDPOINT` | provider default | Reverse (point to address) endpoint override. |
| `VITE_GEOCODER_EMAIL` | unset | Contact email sent as the `email` query parameter to identify your client to Nominatim. |
| `VITE_GEOCODER_LOCATOR` | set from Settings | The selected organization locator as JSON (`id`, `name`, `url`, optional `portalUrl` and capabilities), for `arcgis-locator`. |
