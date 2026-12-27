// `@geolibre/core/worker-safe`: the store-free helpers the client-side
// processing tools use, for code that runs in a Web Worker.
//
// The package root re-exports the Zustand store and everything else in core, so
// a worker importing a single helper from it bundled all of that (the Turf tool
// worker was ~0.9 MB, most of it unused). These modules have no store, DOM or
// map dependencies. Everything here is also exported from the package root, and
// both paths resolve to the same module instances, so module state (the active
// planetary body) is shared between them on the main thread.
export type { GeoLibreLayer } from "./types";
export {
  DEFAULT_ELLIPSOID_ID,
  bodyLengthToEarth,
  earthLengthToBody,
  getActiveBodyRadiusRatio,
  getActiveEllipsoid,
  getActiveMeanRadiusMeters,
  getEllipsoid,
  latLonBoxArea,
  setActiveEllipsoidId,
  type Ellipsoid,
} from "./ellipsoids";
export { decodePolyline, decodePolylineDetailed, encodePolyline } from "./polyline";
export { horizontalBbox } from "./geojson-z";
export {
  antimeridianAwareBbox,
  contiguousCenterLongitude,
  contiguousGeometryBounds,
  partLongitudeIntervals,
  shortestLongitudeExtent,
  splitPolygonalAtAntimeridian,
  unwrapPolygonal,
  type ContiguousGeometryBounds,
  type PlanarPolygonIntersectFn,
} from "./antimeridian";
export { layerJoinKey } from "./joins";
export { compareSequenceValues } from "./sequence-order";
// Project History's compare view parses and diffs projects off the main thread.
export type { GeoLibreProject } from "./types";
export { parseProject } from "./project";
export { diffProjects, type ProjectDiff } from "./project-diff";
export * from "./geoarrow";
export {
  getLayerFeatureCount,
  hasLayerVectorData,
  materializeLayerGeoJson,
  resolveLayerGeoArrow,
} from "./vector-dataset-store";
export * from "./reactive-dataflow";
// The sun ephemeris the Sun control and the Building shadows raster tool
// share (#3698). It has no store or DOM dependency.
export {
  julianDay,
  solarEphemeris,
  subsolarPoint,
  sunPosition,
  type SolarEphemeris,
  type SunPosition,
} from "./solar-position";
// CRS helpers the browser raster tools run in their worker (issue #3701).
export {
  datumShiftInfoFor,
  datumShiftInfoForWkt,
  normalizeProj4Definition,
  withGeoKeysDatumShift,
  withWktDatumShift,
  type DatumShiftInfo,
  type DatumShiftMethod,
} from "./datum-shift";
export * from "./crs-transform";
export { readZipCentralDirectoryInfo, type ZipCentralDirectoryInfo } from "./zip-directory";
