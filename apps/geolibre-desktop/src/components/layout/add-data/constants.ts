/**
 * Constants and default values shared across the Add Data dialog sources.
 */

import { zarrIndexSelector, type ZarrLayerSelector } from "@geolibre/core";
import type { ArcGISLayerType } from "@geolibre/plugins";
import type { AddDataKind, DelimitedTextDelimiter } from "./types";

// ~10 MB; deck-viz data is stored inline in the project file, so warn (but do
// not block) when a very large payload would bloat saved projects.
export const DECK_VIZ_SIZE_WARN_BYTES = 10 * 1024 * 1024;

/** The `addData.kind.<key>` segments, kept as a literal union so the dialog's
 * `t(\`addData.kind.${key}.label\`)` lookups stay type-checked against en.json. */
export type KindI18nKey =
  | "xyz"
  | "wcs"
  | "wms"
  | "csw"
  | "wfs"
  | "wmts"
  | "ogcFeatures"
  | "ogcCoverages"
  | "ogcVectorTiles"
  | "gpx"
  | "geopdf"
  | "landxml"
  | "indoorgml"
  | "cityjson"
  | "georss"
  | "geoBoundaries"
  | "delimitedText"
  | "cad"
  | "gdb"
  | "photos"
  | "mbtiles"
  | "polyline"
  | "arcgis"
  | "postgres"
  | "mssql"
  | "iceberg"
  | "warehouse"
  | "streaming"
  | "deckglViz"
  | "video"
  | "cesiumIon"
  | "czml"
  | "kml";

/**
 * Maps each Add Data kind to its `addData.kind.<key>` i18n segment. The dialog
 * title and description are resolved via `t()` from these keys; `en.json` is the
 * source of truth (see `i18n/locales/en.json`).
 */
export const KIND_I18N_KEY: Record<
  Exclude<AddDataKind, "pmtiles" | "zarr" | "raster">,
  KindI18nKey
> = {
  xyz: "xyz",
  wcs: "wcs",
  wms: "wms",
  csw: "csw",
  wfs: "wfs",
  wmts: "wmts",
  "ogc-features": "ogcFeatures",
  "ogc-coverages": "ogcCoverages",
  "ogc-vector-tiles": "ogcVectorTiles",
  gpx: "gpx",
  geopdf: "geopdf",
  landxml: "landxml",
  indoorgml: "indoorgml",
  cityjson: "cityjson",
  georss: "georss",
  geoboundaries: "geoBoundaries",
  "delimited-text": "delimitedText",
  cad: "cad",
  gdb: "gdb",
  photos: "photos",
  mbtiles: "mbtiles",
  polyline: "polyline",
  arcgis: "arcgis",
  postgres: "postgres",
  mssql: "mssql",
  iceberg: "iceberg",
  warehouse: "warehouse",
  streaming: "streaming",
  "deckgl-viz": "deckglViz",
  video: "video",
  "cesium-ion": "cesiumIon",
  czml: "czml",
  kml: "kml",
};

export const DEFAULT_XYZ_URL =
  "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}";
export const DEFAULT_WMS_ENDPOINT =
  "https://imagery.nationalmap.gov/arcgis/services/USGSNAIPImagery/ImageServer/WMSServer";
export const DEFAULT_WMS_LAYERS = "USGSNAIPImagery:FalseColorComposite";
// GEBCO global ocean bathymetry — a keyless WMS 1.3.0 service serving the latest
// GEBCO grid as a shaded-relief image (Web Mercator supported, so it renders on
// MapLibre). Sourced from the General Bathymetric Chart of the Oceans; requires
// attribution and must not be used for navigation. See gebco.net/data-products.
export const GEBCO_WMS_ENDPOINT = "https://wms.gebco.net/mapserv";
export const GEBCO_WMS_LAYERS = "GEBCO_LATEST";
/** USGS MRLC NLCD 2021 land cover (CONUS); its capabilities advertise a legend. */
export const NLCD_WMS_ENDPOINT = "https://www.mrlc.gov/geoserver/mrlc_display/wms";
export const NLCD_WMS_LAYERS = "NLCD_2021_Land_Cover_L48";
// GEBCO's license requires its imagery credit the source. `attributionForTileUrl`
// (helpers) attaches this to any GEBCO WMS layer, however it was added (the sample
// below or a hand-pasted wms.gebco.net URL).
// NOTE: the `GEBCO_LATEST` layer always resolves to GEBCO's newest annual grid,
// but the year below is not derived from anything — unlike the EOX credit above,
// whose year lives in the tile URL. Bump this year by hand when GEBCO ships a new
// annual release (e.g. GEBCO_2027) so the citation does not drift from the data.
export const GEBCO_ATTRIBUTION =
  'Imagery reproduced from the GEBCO Compilation Group (2026) GEBCO Grid, <a href="https://www.gebco.net" target="_blank" rel="noreferrer">GEBCO</a>';
export const DEFAULT_WFS_ENDPOINT = "https://ahocevar.com/geoserver/wfs";
export const DEFAULT_WFS_TYPE_NAME = "topp:states";
// EOX "Sentinel-2 cloudless" — a global, keyless RESTful WMTS imagery layer
// (CC BY 4.0, contains modified Copernicus Sentinel data). Chosen so the WMTS
// sample doesn't hardcode an Esri/ArcGIS web service. Its GoogleMapsCompatible
// matrix set serves through ~zoom 18 (building level), on par with the OSM and
// OpenTopoMap samples, so it doesn't collapse to blank tiles at ordinary zooms.
export const DEFAULT_WMTS_URL =
  "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/{z}/{y}/{x}.jpg";
export const SWISSTOPO_WMTS_3857_CAPABILITIES_URL =
  "https://wmts.geo.admin.ch/EPSG/3857/1.0.0/WMTSCapabilities.xml";
export const SWISSTOPO_WMTS_2056_CAPABILITIES_URL =
  "https://wmts.geo.admin.ch/EPSG/2056/1.0.0/WMTSCapabilities.xml";
// EOX Sentinel-2 cloudless is CC BY 4.0, so its imagery must credit the source
// in the map's attribution control. `attributionForTileUrl` (helpers) attaches
// this to any EOX tile layer, however it was added.
export const EOX_S2CLOUDLESS_ATTRIBUTION =
  'Sentinel-2 cloudless 2025 by <a href="https://s2maps.eu" target="_blank" rel="noreferrer">EOX IT Services GmbH</a> (contains modified Copernicus Sentinel data 2025)';
// pygeoapi's public demo, the reference OGC API - Features implementation. Its
// `lakes` collection is a small global polygon set, and the server caps `limit`
// at 10 per page, so the sample also exercises the `next`-link paging walk.
export const DEFAULT_OGC_FEATURES_ENDPOINT = "https://demo.pygeoapi.io/master";
export const DEFAULT_OGC_FEATURES_COLLECTION = "lakes";
// PDOK BGT (Dutch large-scale base map) served as OGC API - Tiles vector tiles.
// The style document carries the source-layer names the TileJSON omits; both
// are prefilled so the sample works out of the box (zoom into the Netherlands).
export const DEFAULT_OGC_VECTOR_TILES_URL =
  "https://api.pdok.nl/lv/bgt/ogc/v1/tiles/WebMercatorQuad?f=tilejson";
export const DEFAULT_OGC_VECTOR_TILES_STYLE_URL =
  "https://api.pdok.nl/lv/bgt/ogc/v1/styles/bgt_standaardvisualisatie__webmercatorquad?f=mapbox";
export const DEFAULT_GPX_URL = "https://data.source.coop/giswqs/opengeos/fells_loop.gpx";
// Synthetic CC0 civil-design datasets offered in the LandXML dialog. The files
// are hosted on Source Cooperative with the other GeoLibre samples. Their CRS
// values are also embedded in the documents, but keeping them here lets the UI
// fill the field before the remote file is downloaded.
export const LANDXML_SAMPLES: readonly {
  label: string;
  url: string;
  crs: string;
}[] = [
  {
    label: "Boston civic site (WGS 84)",
    url: "https://data.source.coop/opengeos/geolibre/landxml-samples/landxml-boston-site-wgs84.xml",
    crs: "EPSG:4326",
  },
  {
    label: "Minneapolis road corridor (UTM 15N)",
    url: "https://data.source.coop/opengeos/geolibre/landxml-samples/landxml-minneapolis-road-utm15n.xml",
    crs: "EPSG:26915",
  },
  {
    label: "London earthworks (British National Grid)",
    url: "https://data.source.coop/opengeos/geolibre/landxml-samples/landxml-london-earthworks-bng.xml",
    crs: "EPSG:27700",
  },
];
/**
 * IndoorGML samples (issue #3341). FJK-Haus is STEMLab's IndoorGML 1.0.3 model
 * of the KIT FZK-Haus (MIT licence), in UTM zone 32N with no `srsName`, so the
 * CRS is given here.
 */
export const INDOORGML_SAMPLES: readonly {
  label: string;
  name: string;
  url: string;
  crs: string;
}[] = [
  {
    label: "FJK-Haus (IndoorGML 1.0, UTM 32N)",
    name: "FJK-Haus",
    url: "https://data.source.coop/giswqs/opengeos/FJK-Haus_IndoorGML.gml",
    crs: "EPSG:25832",
  },
];
// USGS "Magnitude 2.5+ Earthquakes, Past Day" Atom feed (Simple georss:point).
export const DEFAULT_GEORSS_URL =
  "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.atom";
export const DEFAULT_DELIMITED_TEXT_URL = "https://data.source.coop/giswqs/opengeos/us_cities.csv";
export const DEFAULT_DELIMITED_TEXT_LATITUDE_FIELD = "latitude";
export const DEFAULT_DELIMITED_TEXT_LONGITUDE_FIELD = "longitude";
// MapLibre's georeferenced video sample, pre-filled so the dialog works out of
// the box. The corners are [lng, lat] pairs.
export const DEFAULT_VIDEO_MP4_URL = "https://static-assets.mapbox.com/mapbox-gl-js/drone.mp4";
export const DEFAULT_VIDEO_WEBM_URL = "https://static-assets.mapbox.com/mapbox-gl-js/drone.webm";
export const DEFAULT_VIDEO_TOP_LEFT = "-122.51596391201019, 37.56238816766053";
export const DEFAULT_VIDEO_TOP_RIGHT = "-122.51467645168304, 37.56410183312965";
export const DEFAULT_VIDEO_BOTTOM_RIGHT = "-122.51309394836426, 37.563391708549425";
export const DEFAULT_VIDEO_BOTTOM_LEFT = "-122.51423120498657, 37.56161849366671";
export const DEFAULT_ARCGIS_FEATURE_URL =
  "https://services3.arcgis.com/GVgbJbqm8hXASVYi/arcgis/rest/services/USA_Major_Cities/FeatureServer/0";
export const DEFAULT_ARCGIS_VECTOR_TILE_URL =
  "https://vectortileservices3.arcgis.com/GVgbJbqm8hXASVYi/arcgis/rest/services/Santa_Monica_parcels_VTL/VectorTileServer";
// USGS National Boundaries Dataset (states, counties, tribal and federal areas).
// A keyless *dynamic* (uncached) MapServer, so it exercises the `/export` path
// rather than a tile cache.
export const DEFAULT_ARCGIS_MAP_SERVICE_URL =
  "https://carto.nationalmap.gov/arcgis/rest/services/govunits/MapServer";
// USGS 3DEP bare-earth elevation, a keyless ImageServer that renders through
// `/exportImage` (it has no tile cache) and accepts rendering rules.
export const DEFAULT_ARCGIS_IMAGE_SERVICE_URL =
  "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer";
export const DEFAULT_ARCGIS_URLS: Record<ArcGISLayerType, string> = {
  feature: DEFAULT_ARCGIS_FEATURE_URL,
  "vector-tile": DEFAULT_ARCGIS_VECTOR_TILE_URL,
  "map-service": DEFAULT_ARCGIS_MAP_SERVICE_URL,
  "image-service": DEFAULT_ARCGIS_IMAGE_SERVICE_URL,
};
// Keep in sync with GPX_PROXY_PATH in vite.config.ts (the dev proxy binds it there).
export const GPX_PROXY_PATH = "/__geolibre_gpx_proxy";
// Keep in sync with the dedicated content-negotiating route in vite.config.ts.
export const OGC_COVERAGE_PROXY_PATH = "/__geolibre_coverage_proxy";
// Keep in sync with WMS_PROXY_PATH in vite.config.ts (the dev proxy binds it
// there). Used to fetch a WMS GetCapabilities document without tripping CORS.
export const WMS_PROXY_PATH = "/__geolibre_wms_proxy";
// Keep in sync with CSW_PROXY_PATH in vite.config.ts. Used to fetch a CSW
// GetRecords response (and a record's GeoJSON) without tripping CORS.
export const CSW_PROXY_PATH = "/__geolibre_csw_proxy";
// Keep in sync with WFS_PROXY_PATH in vite.config.ts. Used to fetch a WFS
// GetCapabilities document (and GetFeature responses) without tripping CORS.
export const WFS_PROXY_PATH = "/__geolibre_wfs_proxy";
// Keep in sync with WMTS_PROXY_PATH in vite-dev-proxy.ts. Used to fetch a WMTS
// GetCapabilities document without tripping CORS.
export const WMTS_PROXY_PATH = "/__geolibre_wmts_proxy";
// PostgreSQL connection persistence constants moved to
// lib/saved-postgres-connections.ts alongside the helpers that use them.
// Cross-project catalog of reusable web-service layer definitions (see
// service-library.ts). Bumping the key would orphan a user's saved services.
export const SERVICE_LIBRARY_STORAGE_KEY = "geolibre.serviceLibrary";
export const MAX_SAVED_SERVICES = 200;
// Ids of built-in presets the user deleted from the service library.
export const HIDDEN_BUILTIN_SERVICES_STORAGE_KEY = "geolibre.serviceLibrary.hiddenBuiltins";
// Last File Geodatabase (and feature class) added through the GDB source, so
// reopening the panel restores the selection instead of starting blank.
export const LAST_GEODATABASE_STORAGE_KEY = "geolibre.lastGeodatabase";
// A short list of common coordinate systems offered as quick presets wherever a
// source CRS is named by hand: the Add CAD Layer dialog (CAD files carry no CRS
// of their own) and the Add Delimited Text Layer dialog (a CSV's coordinate
// columns may be in any CRS). The labels are CRS proper names and stay
// untranslated; selecting one fills the free-text EPSG field, which remains the
// source of truth.
export const COMMON_CRS_PRESETS: readonly { label: string; value: string }[] = [
  { label: "WGS 84 (EPSG:4326)", value: "EPSG:4326" },
  { label: "Web Mercator (EPSG:3857)", value: "EPSG:3857" },
  { label: "NAD83 (EPSG:4269)", value: "EPSG:4269" },
  { label: "NAD83 / UTM zone 15N (EPSG:26915)", value: "EPSG:26915" },
  { label: "NAD83 / Conus Albers (EPSG:5070)", value: "EPSG:5070" },
  { label: "British National Grid (EPSG:27700)", value: "EPSG:27700" },
  { label: "ETRS89 / UTM zone 32N (EPSG:25832)", value: "EPSG:25832" },
];

// Sample CAD drawings offered in the Add CAD Layer dialog's "Load sample data"
// dropdown. Each is a recognizable dataset written in a known CRS (CAD carries
// none), so selecting one fetches the file and pre-fills the matching EPSG; a
// blank `crs` loads the drawing as-is (already lon/lat). Hosted on Source
// Cooperative alongside the other GeoLibre samples.
export const CAD_SAMPLES: readonly {
  label: string;
  url: string;
  crs: string;
}[] = [
  {
    label: "US states (Albers, EPSG:5070)",
    url: "https://data.source.coop/giswqs/opengeos/us_states_albers_5070.dxf",
    crs: "EPSG:5070",
  },
  {
    label: "NYC boroughs (State Plane, EPSG:2263)",
    url: "https://data.source.coop/giswqs/opengeos/nyc_boroughs_stateplane_2263.dxf",
    crs: "EPSG:2263",
  },
  {
    label: "World populated places (WGS84)",
    url: "https://data.source.coop/giswqs/opengeos/ne_populated_places_wgs84.dxf",
    crs: "",
  },
];

// Public CSW catalogs offered in the Add CSW Catalog dialog's "Load sample data"
// dropdown. A CSW endpoint is unguessable, so without these the panel opens on an
// empty field with nothing to try. Each entry was checked to answer an anonymous
// GetRecords over CORS *and* to return records carrying WMS/WFS/ArcGIS/GeoJSON
// online resources, which is what makes the result list's Add buttons appear —
// a conforming catalog whose records advertise no services (the pycsw demo
// servers, for one) searches fine but offers nothing to add. A broad listing
// buries those records, so three entries ship the keyword "WMS": it is the word
// service-backed records carry in their own metadata, and searching it fills the
// first page with entries that have something to add. Open Canada needs no
// keyword and its unfiltered listing also advertises GeoJSON, which the dialog
// adds to the map directly instead of handing off to another source. Labels are
// organization names, so like CAD_SAMPLES above they stay untranslated.
export const CSW_SAMPLES: readonly {
  label: string;
  endpoint: string;
  keyword: string;
}[] = [
  {
    label: "Open Canada (Government of Canada)",
    endpoint: "https://csw.open.canada.ca/geonetwork/srv/csw",
    keyword: "",
  },
  {
    label: "European Environment Agency (SDI)",
    endpoint: "https://sdi.eea.europa.eu/catalogue/srv/eng/csw",
    keyword: "WMS",
  },
  {
    label: "geocat.ch (Swiss geodata catalog)",
    endpoint: "https://www.geocat.ch/geonetwork/srv/eng/csw",
    keyword: "WMS",
  },
  {
    label: "Nationaal Georegister (Netherlands)",
    endpoint: "https://nationaalgeoregister.nl/geonetwork/srv/dut/csw",
    keyword: "WMS",
  },
];

/** A public Zarr store the Add Zarr Layer form can fill itself in with. */
export interface ZarrSample {
  label: string;
  url: string;
  variable: string;
  clim: [number, number];
  /** A GeoLibre ramp name (see `VECTOR_COLOR_RAMPS`). */
  colormap: string;
  /** Slice of each non-spatial dimension, as the Time Slider writes it. */
  selector?: ZarrLayerSelector;
}

// Samples for the Add Zarr Layer form on the 3D globe (opengeos/GeoLibre#2261).
// Each is a public, CORS-enabled store in EPSG:4326 or EPSG:3857 with
// longitudes in -180..180, which is what the globe's zarr-cesium provider can
// place (a 0..360 grid such as NOC's ERA5 hurricane store draws nothing). They
// cover the layouts it reads: a single-scale v2 cube with an int64 CF time axis
// (NOAA, which also binds to the Time Slider), a v2 ndpyramid with band/month
// dimensions (CarbonPlan), and v2 and v3 multiscale ocean model output with
// depth (NOC's NEMO runs, from zarr-cesium's own demo). Labels name the dataset
// and its publisher, so like CAD_SAMPLES above they stay untranslated.
export const ZARR_GLOBE_SAMPLES: readonly ZarrSample[] = [
  {
    label: "Sea surface temperature, monthly 1981-2023 (NOAA OISST)",
    url: "https://data.source.coop/opengeos/data/zarr/noaa-oisst-v2-monthly.zarr",
    variable: "sst",
    clim: [-2, 32],
    colormap: "turbo",
  },
  {
    label: "Air temperature, January climatology (CarbonPlan)",
    url: "https://carbonplan-maps.s3.us-west-2.amazonaws.com/v2/demo/4d/tavg-prec-month",
    variable: "climate",
    clim: [-20, 30],
    colormap: "coolwarm",
    // band 0 is `tavg` (band 1 is `prec`); month 0 is January.
    selector: zarrIndexSelector({ band: 0, month: 0 }),
  },
  {
    label: "Precipitation, July climatology (CarbonPlan)",
    url: "https://carbonplan-maps.s3.us-west-2.amazonaws.com/v2/demo/4d/tavg-prec-month",
    variable: "climate",
    clim: [0, 300],
    colormap: "blues",
    selector: zarrIndexSelector({ band: 1, month: 6 }),
  },
  {
    label: "Ocean temperature at the surface, yearly (NOC NEMO eORCA025)",
    url: "https://atlantis-vis-o.s3-ext.jc.rl.ac.uk/noc-npd-era5-demo/npd-eorca025-era5v1/gn/T1y_4d/thetao_con",
    variable: "thetao_con",
    clim: [0, 30],
    colormap: "plasma",
    selector: zarrIndexSelector({ deptht: 0, time: 0 }),
  },
  {
    label: "Sea surface salinity, daily (NOC NEMO eORCA1)",
    url: "https://atlantis-vis-o.s3-ext.jc.rl.ac.uk/nemotest101/pyramid2/T1d/sos_abs.zarr",
    variable: "sos_abs",
    clim: [30, 37],
    colormap: "viridis",
  },
];

export const DELIMITED_TEXT_DELIMITERS: Record<
  Exclude<DelimitedTextDelimiter, "custom">,
  string
> = {
  comma: ",",
  pipe: "|",
  semicolon: ";",
  tab: "\t",
};
