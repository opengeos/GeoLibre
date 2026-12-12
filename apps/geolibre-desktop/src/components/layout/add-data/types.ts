/**
 * Shared types for the Add Data dialog and its per-source subcomponents.
 */

export type AddDataKind =
  | "xyz"
  | "wcs"
  | "wms"
  | "csw"
  | "wfs"
  | "wmts"
  | "ogc-features"
  | "ogc-coverages"
  | "ogc-vector-tiles"
  | "gpx"
  | "geopdf"
  | "landxml"
  | "indoorgml"
  | "cityjson"
  | "georss"
  | "geoboundaries"
  | "delimited-text"
  | "cad"
  | "gdb"
  | "photos"
  | "raster"
  | "zarr"
  | "pmtiles"
  | "mbtiles"
  | "polyline"
  | "arcgis"
  | "postgres"
  | "mssql"
  | "iceberg"
  | "warehouse"
  | "streaming"
  | "deckgl-viz"
  | "video"
  | "cesium-ion"
  | "czml"
  | "kml";

/** A data source loadable either from a remote URL or a local file. */
export type FeedMode = "url" | "file";
export type GpxMode = FeedMode;
export type GpxLayerKind = "waypoints" | "tracks" | "trackPoints" | "routes" | "routePoints";
export type LandXmlMode = FeedMode;
export type IndoorGmlMode = FeedMode;
export type CityJsonMode = FeedMode;
export type GeoRssMode = FeedMode;
export type DelimitedTextMode = FeedMode;
export type DelimitedTextDelimiter = "comma" | "tab" | "semicolon" | "pipe" | "custom";
/** Whether the delimited-text source builds points from coordinate columns or by geocoding addresses. */
export type DelimitedTextImportMode = "coordinates" | "addresses";
