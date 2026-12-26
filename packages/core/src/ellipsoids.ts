/**
 * Celestial-body ellipsoids and the planetary basemaps that pair with them.
 *
 * GeoLibre is Earth-centric by construction: the default map is Web Mercator
 * and all vector data is kept as lon/lat GeoJSON. This module does *not*
 * change that (a map drawn in a body's own polar or simple-cylindrical CRS is
 * `map-crs.ts`). What it adds is a per-project notion of *which body* the
 * coordinates describe, so that:
 *
 *   - distance / area / scale measurements use that body's radius instead of a
 *     hardcoded Earth radius, and
 *   - Moon / Mars basemaps (published in a Web-Mercator tiling scheme) can be
 *     selected like any other basemap.
 *
 * The active ellipsoid is a lightweight module-level singleton kept in sync with
 * the project's map preferences (see the store's `setPreferences`). Measurement
 * helpers read it lazily at call time, so callers in other packages don't need
 * the value threaded through their signatures — a deliberate prototype-friendly
 * shortcut over a full CRS/context refactor.
 */

/** A biaxial (rotational) ellipsoid describing a celestial body. */
export interface Ellipsoid {
  /** Stable id persisted in the project (`map.ellipsoidId`). */
  id: string;
  /** Human-readable name shown in the UI. */
  name: string;
  /** Equatorial (semi-major) radius in metres — the "web mercator" radius. */
  semiMajorAxisMeters: number;
  /**
   * Inverse flattening `1/f`. `0` denotes a perfect sphere (Moon), in which case
   * the polar radius equals {@link semiMajorAxisMeters}.
   */
  inverseFlattening: number;
}

/**
 * Built-in ellipsoids. Earth is WGS 84; every other body uses IAU-adopted
 * figures. Only Earth and Mars are appreciably oblate; the rest are modelled as
 * spheres (`inverseFlattening: 0`), which is how the IAU/USGS simple-cylindrical
 * products treat them and is well within the accuracy MapLibre's unit-sphere
 * rendering can represent anyway.
 */
export const ELLIPSOIDS = [
  {
    id: "earth",
    name: "Earth (WGS 84)",
    semiMajorAxisMeters: 6378137,
    inverseFlattening: 298.257223563,
  },
  {
    id: "moon",
    name: "Moon",
    semiMajorAxisMeters: 1737400,
    inverseFlattening: 0,
  },
  {
    id: "mars",
    name: "Mars (IAU 2000)",
    semiMajorAxisMeters: 3396190,
    inverseFlattening: 169.894447,
  },
  {
    id: "mercury",
    name: "Mercury",
    semiMajorAxisMeters: 2439400,
    inverseFlattening: 0,
  },
  {
    id: "venus",
    name: "Venus",
    semiMajorAxisMeters: 6051800,
    inverseFlattening: 0,
  },
  {
    id: "io",
    name: "Io",
    semiMajorAxisMeters: 1821600,
    inverseFlattening: 0,
  },
  {
    id: "europa",
    name: "Europa",
    semiMajorAxisMeters: 1560800,
    inverseFlattening: 0,
  },
  {
    id: "ganymede",
    name: "Ganymede",
    semiMajorAxisMeters: 2631200,
    inverseFlattening: 0,
  },
  {
    id: "callisto",
    name: "Callisto",
    semiMajorAxisMeters: 2410300,
    inverseFlattening: 0,
  },
  {
    id: "titan",
    name: "Titan",
    semiMajorAxisMeters: 2574730,
    inverseFlattening: 0,
  },
  {
    id: "pluto",
    name: "Pluto",
    semiMajorAxisMeters: 1188300,
    inverseFlattening: 0,
  },
  {
    id: "charon",
    name: "Charon",
    semiMajorAxisMeters: 606000,
    inverseFlattening: 0,
  },
] as const satisfies readonly Ellipsoid[];

export type EllipsoidId = (typeof ELLIPSOIDS)[number]["id"];

export const DEFAULT_ELLIPSOID_ID: EllipsoidId = "earth";

/** Look an ellipsoid up by id, falling back to Earth for unknown ids. */
export function getEllipsoid(id: string | undefined): Ellipsoid {
  return (
    ELLIPSOIDS.find((e) => e.id === id) ?? ELLIPSOIDS.find((e) => e.id === DEFAULT_ELLIPSOID_ID)!
  );
}

/**
 * Mean radius `R = (2a + b) / 3` in metres, where `b` is the polar radius
 * derived from the inverse flattening. This is the radius used for spherical
 * (haversine) distance and area math.
 */
export function meanRadiusMeters(ellipsoid: Ellipsoid): number {
  const a = ellipsoid.semiMajorAxisMeters;
  if (!ellipsoid.inverseFlattening) return a;
  const f = 1 / ellipsoid.inverseFlattening;
  const b = a * (1 - f);
  return (2 * a + b) / 3;
}

/** Earth's mean radius in metres — the radius Turf.js and MapLibre bake in. */
export const EARTH_MEAN_RADIUS_METERS = meanRadiusMeters(ELLIPSOIDS.find((e) => e.id === "earth")!);

// --- Active ellipsoid singleton -------------------------------------------

let activeEllipsoidId: EllipsoidId = DEFAULT_ELLIPSOID_ID;

/**
 * Point the measurement helpers at a body. Unknown ids fall back to Earth so a
 * malformed project can never break measurements. Safe to call on every
 * preferences change; it is a cheap assignment.
 */
export function setActiveEllipsoidId(id: string | undefined): void {
  activeEllipsoidId = getEllipsoid(id).id as EllipsoidId;
}

export function getActiveEllipsoid(): Ellipsoid {
  return getEllipsoid(activeEllipsoidId);
}

/** Mean radius (metres) of the active body — for haversine distance/area. */
export function getActiveMeanRadiusMeters(): number {
  return meanRadiusMeters(getActiveEllipsoid());
}

/** Semi-major axis (metres) of the active body — for its Web-Mercator scale. */
export function getActiveSemiMajorAxisMeters(): number {
  return getActiveEllipsoid().semiMajorAxisMeters;
}

// --- Earth-locked geodesy correction ---------------------------------------

/**
 * The active body's mean radius as a fraction of Earth's — `R_body / R_earth`,
 * and exactly `1` on Earth.
 *
 * Everything GeoLibre measures ultimately comes from lon/lat *angles*, and the
 * only thing that turns an angle into a ground distance is the radius it is
 * multiplied by. Turf.js hardcodes Earth's, with no per-call override (that is
 * the "Turf is Earth-locked" half of GeoLibre#1128), so rather than patch or
 * replace Turf we post-scale what it returns and pre-scale what we hand it. The
 * result is exact for a sphere, which is how every non-Earth body GeoLibre
 * offers is modelled anyway, and within Mars' 0.6% flattening at worst.
 *
 * Suggested by @thareUSGS (USGS Astrogeology) on GeoLibre#1128 as the practical
 * workaround planetary web maps have long used on Earth-locked engines.
 */
export function getActiveBodyRadiusRatio(): number {
  return getActiveMeanRadiusMeters() / EARTH_MEAN_RADIUS_METERS;
}

const DEG_TO_RAD = Math.PI / 180;

/**
 * Area in square metres of the box bounded by the meridians `west` and `east`
 * and the parallels `south` and `north` (degrees). `east - west` may span up
 * to 360°; a box with `east < west` crosses the antimeridian and spans
 * `east - west + 360`. Latitudes are clamped to ±90°.
 *
 * Its edges along parallels are not geodesics, so this is the closed form for
 * a zone of the ellipsoid, b² Δλ [F(φ₂) − F(φ₁)] with
 * F(φ) = sin φ / (2 (1 − e² sin² φ)) + atanh(e sin φ) / (2e), which reduces to
 * R² Δλ (sin φ₂ − sin φ₁) on a sphere and uses atan for a prolate figure
 * (e² < 0). It holds up to the whole body, unlike a ring of geodesics, which
 * would go the short way round a box wider than 180°.
 */
export function latLonBoxArea(
  west: number,
  south: number,
  east: number,
  north: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  const a = ellipsoid.semiMajorAxisMeters;
  const f = ellipsoid.inverseFlattening ? 1 / ellipsoid.inverseFlattening : 0;
  const b = a * (1 - f);
  const e2 = f * (2 - f);
  const e = Math.sqrt(Math.abs(e2));
  const zone = (lat: number): number => {
    const s = Math.sin(Math.max(-90, Math.min(90, lat)) * DEG_TO_RAD);
    if (e === 0) return s;
    const tail = e2 > 0 ? Math.atanh(e * s) : Math.atan(e * s);
    return s / (2 * (1 - e2 * s * s)) + tail / (2 * e);
  };
  // A negative span crosses the antimeridian; wrapping it into [0°, 360°)
  // also keeps unwrapped longitudes such as 200 to -200 from giving a
  // negative area.
  const span = east < west ? (((east - west) % 360) + 360) % 360 : east - west;
  const dLon = Math.min(360, span) * DEG_TO_RAD;
  return b * b * dLon * Math.abs(zone(north) - zone(south));
}

/**
 * Convert a length Turf.js measured on Earth into the active body's true ground
 * length (or `ellipsoid`'s, when supplied). A no-op on Earth.
 *
 * Use on anything Turf *returns* — a distance, a length, a perimeter.
 *
 * The correction is a dimensionless ratio, so it is unit-agnostic: pass the
 * length in whatever unit Turf gave it back (metres, kilometres, miles) and the
 * result is in that same unit. There is no hidden unit conversion here.
 */
export function earthLengthToBody(
  length: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  return length * (meanRadiusMeters(ellipsoid) / EARTH_MEAN_RADIUS_METERS);
}

/**
 * Convert a true ground length on the active body into the Earth-equivalent
 * length to hand Turf.js. A no-op on Earth.
 *
 * Use on anything passed *into* Turf as a distance — a buffer width, a circle
 * or sector radius, a search threshold — so the resulting geometry spans that
 * distance on this body rather than on Earth.
 *
 * Unit-agnostic like {@link earthLengthToBody}: pass the length in whatever
 * unit you are about to hand Turf alongside it, and the result is in that unit.
 */
export function bodyLengthToEarth(length: number): number {
  return length / getActiveBodyRadiusRatio();
}

/**
 * Convert an area Turf.js measured on Earth into the active body's true ground
 * area. A no-op on Earth.
 *
 * Areas scale with the *square* of the radius ratio, so this is not the same
 * correction as {@link earthLengthToBody}. Unit-agnostic in the same way, for
 * whatever squared unit the area is expressed in.
 */
export function earthAreaToBody(area: number): number {
  const ratio = getActiveBodyRadiusRatio();
  return area * ratio * ratio;
}

// --- Planetary basemaps ----------------------------------------------------

/**
 * A raster basemap for a celestial body — the Moon and Mars mosaics, plus the
 * Earth satellite imagery the planet switcher pairs with Earth. The tiles are
 * XYZ (or TMS, see {@link scheme}) images in that body's Web-Mercator scheme, so
 * MapLibre renders them directly. The `styleUrl` is a `geolibre://basemap/<id>`
 * sentinel; the map controller expands it into a raster style at apply time (it
 * is not a fetchable URL).
 */
export interface PlanetaryBasemap {
  id: string;
  name: string;
  /** Sentinel stored as the basemap style URL. */
  styleUrl: string;
  /** XYZ (or TMS, see {@link scheme}) tile template. */
  tileUrl: string;
  /**
   * Tile row ordering. OpenPlanetaryMap's single-layer raster mosaics (the S3
   * datasets) are published as **TMS** (tile origin bottom-left, Y flipped),
   * whereas the CARTO `opmbuilder` named maps are standard **XYZ**. Omit for
   * XYZ; MapLibre defaults to `"xyz"` when `scheme` is absent.
   */
  scheme?: "tms";
  /** Max native zoom of the source (MapLibre overzooms beyond this). */
  maxZoom: number;
  /** Attribution shown on the map. */
  attribution: string;
  /** The body this basemap depicts, so selecting it can set the ellipsoid. */
  ellipsoidId: EllipsoidId;
  /**
   * The USGS Astrogeology WMS layer behind a {@link USGS_WMS_PROTOCOL} tile URL.
   * Those layers are equirectangular only, so `@geolibre/map` requests one WMS
   * window per tile and warps it to Web Mercator in the browser.
   */
  wms?: UsgsWmsLayer;
}

/** A layer on the USGS Astrogeology MapServer (see {@link USGS_ASTRO_WMS_BASE}). */
export interface UsgsWmsLayer {
  /** MapServer `map=` file path, e.g. `/maps/mercury/mercury_simp_cyl.map`. */
  map: string;
  /** WMS `LAYERS=` value. */
  layer: string;
}

export const PLANETARY_BASEMAP_SENTINEL_PREFIX = "geolibre://basemap/";

const OPM_ATTRIBUTION = '<a href="https://www.openplanetary.org/opm">OpenPlanetaryMap</a>';

/** Data-source credit joined with the OpenPlanetaryMap attribution. */
const opmCredit = (source: string) => `${source} · ${OPM_ATTRIBUTION}`;

// The GeoLibre tiles Worker (workers/tiles), which adds CORS to the OPM S3
// mosaics that lack it. Its dataset keys mirror the DATASETS map in that Worker.
// Tile path: `${TILE_PROXY_BASE}/<dataset>/{z}/{x}/{y}.png`.
const TILE_PROXY_BASE = "https://tiles.geolibre.app/opm";

// The USGS Astrogeology MapServer. Its planetary layers are served only in
// equirectangular EPSG:4326, which MapLibre can't draw, so these basemaps use a
// `usgs-wms://<basemap id>/{z}/{x}/{y}` tile URL handled by a MapLibre custom
// protocol (`@geolibre/map`'s usgs-wms-protocol.ts). The handler fetches the
// WMS window for each tile straight from the browser (the server sends
// `Access-Control-Allow-Origin: *`) and warps it to Web Mercator.
//
// This used to go through the GeoLibre tiles Worker, but USGS now sits behind
// Cloudflare bot protection that answers requests from Cloudflare Workers with
// a 403 block page, so every proxied tile came back blank.
export const USGS_ASTRO_WMS_BASE = "https://planetarymaps.usgs.gov/cgi-bin/mapserv";

/** The MapLibre custom-protocol scheme for reprojected USGS WMS basemaps. */
export const USGS_WMS_PROTOCOL = "usgs-wms";

/** The `{z}/{x}/{y}` tile template for a reprojected USGS WMS basemap. */
const usgsWmsTiles = (id: string) => `${USGS_WMS_PROTOCOL}://${id}/{z}/{x}/{y}`;

// USGS Astrogeology, the origin of every reprojected WMS basemap below.
const USGS_ASTRO_ATTRIBUTION = '<a href="https://astrogeology.usgs.gov/">USGS Astrogeology</a>';

/** Data-source credit joined with the USGS Astrogeology attribution. */
const usgsCredit = (source: string) => `${source} · ${USGS_ASTRO_ATTRIBUTION}`;

// The OpenPlanetaryMap Mars and Moon basemaps
// (https://openplanetarymap.org/basemaps/). Every one is a pre-rendered raster
// served from a CDN — fast and reliable, unlike the USGS Astrogeology MapServer
// these replace, which rendered every tile per request from a cgi-bin.
//
// Two tiling schemes are in play (see PlanetaryBasemap.scheme):
//   - The single-layer OPM mosaics (MOLA/Viking/hillshade/Moon albedo) are TMS.
//   - The multi-layer CARTO `opmbuilder` named maps are standard XYZ.
// maxZoom is each source's probed max native zoom, so MapLibre overzooms (blurs)
// rather than 404s.
//
// CORS: MapLibre GL fetches raster tiles with `fetch()`, which enforces CORS.
// The CARTO `opmbuilder` named maps send `Access-Control-Allow-Origin: *`, so
// they are referenced directly. The single-layer OPM mosaics are served from S3
// buckets that send NO CORS header, so the browser blocks them — those go
// through the GeoLibre tiles Worker (workers/tiles, tiles.geolibre.app), which
// re-emits each tile with CORS and edge-caches it. See TILE_PROXY_BASE.
export const PLANETARY_BASEMAPS: readonly PlanetaryBasemap[] = [
  // --- Mars ---------------------------------------------------------------
  {
    id: "mars-colour-mola-elevation",
    name: "Colour MOLA Elevation",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-colour-mola-elevation`,
    tileUrl: `${TILE_PROXY_BASE}/mars-mola-color-noshade/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 6,
    attribution: opmCredit("NASA / MOLA"),
    ellipsoidId: "mars",
  },
  {
    id: "mars-viking-mdim21",
    name: "Viking MDIM2.1",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-viking-mdim21`,
    tileUrl: `${TILE_PROXY_BASE}/mars-viking-mdim21/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 7,
    attribution: opmCredit("NASA / Viking / USGS"),
    ellipsoidId: "mars",
  },
  {
    id: "mars-hillshade",
    name: "Hillshade",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-hillshade`,
    tileUrl: `${TILE_PROXY_BASE}/mars-hillshade/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 6,
    attribution: opmCredit("NASA / MOLA"),
    ellipsoidId: "mars",
  },
  {
    id: "mars-basemap-v0-2",
    name: "OPM Basemap v0.2",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-basemap-v0-2`,
    tileUrl:
      "https://cartocdn-gusc.global.ssl.fastly.net/opmbuilder/api/v1/map/named/opm-mars-basemap-v0-2/all/{z}/{x}/{y}.png",
    maxZoom: 6,
    attribution: OPM_ATTRIBUTION,
    ellipsoidId: "mars",
  },
  {
    id: "mars-shaded-colour-mola-elevation",
    name: "Shaded Colour MOLA Elevation",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-shaded-colour-mola-elevation`,
    tileUrl: `${TILE_PROXY_BASE}/mars-mola-color/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 6,
    attribution: opmCredit("NASA / MOLA"),
    ellipsoidId: "mars",
  },
  {
    id: "mars-shaded-grayscale-mola-elevation",
    name: "Shaded Grayscale MOLA Elevation",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mars-shaded-grayscale-mola-elevation`,
    tileUrl: `${TILE_PROXY_BASE}/mars-mola-gray/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 9,
    attribution: opmCredit("NASA / MOLA"),
    ellipsoidId: "mars",
  },
  // --- The Moon -----------------------------------------------------------
  {
    id: "moon-hillshaded-albedo",
    name: "Hillshaded Albedo",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}moon-hillshaded-albedo`,
    tileUrl: `${TILE_PROXY_BASE}/moon-hillshaded-albedo/{z}/{x}/{y}.png`,
    scheme: "tms",
    maxZoom: 6,
    attribution: opmCredit("NASA / LOLA / USGS"),
    ellipsoidId: "moon",
  },
  {
    id: "moon-basemap-v0-1",
    name: "OPM Basemap v0.1",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}moon-basemap-v0-1`,
    tileUrl:
      "https://cartocdn-gusc.global.ssl.fastly.net/opmbuilder/api/v1/map/named/opm-moon-basemap-v0-1/all/{z}/{x}/{y}.png",
    maxZoom: 6,
    attribution: OPM_ATTRIBUTION,
    ellipsoidId: "moon",
  },
  // --- Mercury ------------------------------------------------------------
  // USGS Astrogeology WMS layers reprojected to Web Mercator in the browser
  // (see USGS_ASTRO_WMS_BASE). Standard XYZ, so no `scheme`.
  {
    id: "mercury-messenger-color",
    name: "MESSENGER Colour Mosaic",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mercury-messenger-color`,
    tileUrl: usgsWmsTiles("mercury-messenger-color"),
    wms: { map: "/maps/mercury/mercury_simp_cyl.map", layer: "MESSENGER_Color" },
    maxZoom: 7,
    attribution: usgsCredit("NASA / JHU APL / CIW"),
    ellipsoidId: "mercury",
  },
  {
    id: "mercury-messenger",
    name: "MESSENGER Basemap",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}mercury-messenger`,
    tileUrl: usgsWmsTiles("mercury-messenger"),
    wms: { map: "/maps/mercury/mercury_simp_cyl.map", layer: "MESSENGER" },
    maxZoom: 7,
    attribution: usgsCredit("NASA / JHU APL"),
    ellipsoidId: "mercury",
  },
  // --- Venus --------------------------------------------------------------
  {
    id: "venus-magellan",
    name: "Magellan FMAP",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}venus-magellan`,
    tileUrl: usgsWmsTiles("venus-magellan"),
    wms: { map: "/maps/venus/venus_simp_cyl.map", layer: "MAGELLAN" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "venus",
  },
  {
    id: "venus-magellan-color",
    name: "Magellan C3-MDIR Colour",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}venus-magellan-color`,
    tileUrl: usgsWmsTiles("venus-magellan-color"),
    wms: { map: "/maps/venus/venus_simp_cyl.map", layer: "MAGELLAN_color" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "venus",
  },
  // --- Jupiter's Galilean moons -------------------------------------------
  {
    id: "io-galileo-color",
    name: "Galileo SSI Colour",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}io-galileo-color`,
    tileUrl: usgsWmsTiles("io-galileo-color"),
    wms: { map: "/maps/jupiter/io_simp_cyl.map", layer: "SSI_color" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "io",
  },
  {
    id: "europa-galileo-voyager",
    name: "Galileo / Voyager",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}europa-galileo-voyager`,
    tileUrl: usgsWmsTiles("europa-galileo-voyager"),
    wms: { map: "/maps/jupiter/europa_simp_cyl.map", layer: "GALILEO_VOYAGER" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "europa",
  },
  {
    id: "ganymede-galileo-voyager",
    name: "Galileo / Voyager",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}ganymede-galileo-voyager`,
    tileUrl: usgsWmsTiles("ganymede-galileo-voyager"),
    wms: { map: "/maps/jupiter/ganymede_simp_cyl.map", layer: "GALILEO_VOYAGER" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "ganymede",
  },
  {
    id: "callisto-galileo-voyager",
    name: "Galileo / Voyager",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}callisto-galileo-voyager`,
    tileUrl: usgsWmsTiles("callisto-galileo-voyager"),
    wms: { map: "/maps/jupiter/callisto_simp_cyl.map", layer: "GALILEO_VOYAGER" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL"),
    ellipsoidId: "callisto",
  },
  // --- Saturn's moon Titan ------------------------------------------------
  {
    id: "titan-cassini",
    name: "Cassini ISS Mosaic",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}titan-cassini`,
    tileUrl: usgsWmsTiles("titan-cassini"),
    wms: { map: "/maps/saturn/titan_simp_cyl.map", layer: "Titan_ISS_Controlled_Mosaic" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL / SSI"),
    ellipsoidId: "titan",
  },
  {
    id: "titan-hisar",
    name: "Cassini HiSAR Mosaic",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}titan-hisar`,
    tileUrl: usgsWmsTiles("titan-hisar"),
    wms: { map: "/maps/saturn/titan_simp_cyl.map", layer: "Titan_HiSAR_Mosaic" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JPL / USGS"),
    ellipsoidId: "titan",
  },
  // --- Pluto & Charon -----------------------------------------------------
  {
    id: "pluto-mosaic",
    name: "New Horizons Mosaic",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}pluto-mosaic`,
    tileUrl: usgsWmsTiles("pluto-mosaic"),
    wms: { map: "/maps/pluto/pluto_simp_cyl.map", layer: "NEWHORIZONS_PLUTO_MOSAIC" },
    maxZoom: 7,
    attribution: usgsCredit("NASA / JHU APL / SwRI"),
    ellipsoidId: "pluto",
  },
  {
    id: "pluto-color",
    name: "New Horizons Colour Shaded Relief",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}pluto-color`,
    tileUrl: usgsWmsTiles("pluto-color"),
    wms: { map: "/maps/pluto/pluto_simp_cyl.map", layer: "NEWHORIZONS_PLUTO_ClrSHADE" },
    maxZoom: 7,
    attribution: usgsCredit("NASA / JHU APL / SwRI"),
    ellipsoidId: "pluto",
  },
  {
    id: "charon-mosaic",
    name: "New Horizons Mosaic",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}charon-mosaic`,
    tileUrl: usgsWmsTiles("charon-mosaic"),
    wms: { map: "/maps/pluto/charon_simp_cyl.map", layer: "NEWHORIZONS_CHARON_MOSAIC" },
    maxZoom: 6,
    attribution: usgsCredit("NASA / JHU APL / SwRI"),
    ellipsoidId: "charon",
  },
  // --- Earth --------------------------------------------------------------
  // Satellite imagery the planet switcher pairs with Earth. Not shown in the
  // basemap picker's Moon/Mars sections (PLANETARY_BODY_ORDER excludes Earth) —
  // Earth basemaps live in the OpenFreeMap/Protomaps picker. USGS's National Map
  // ImageryOnly tiles are global Web-Mercator XYZ with open CORS.
  {
    id: "earth-usgs-imagery",
    name: "USGS Imagery",
    styleUrl: `${PLANETARY_BASEMAP_SENTINEL_PREFIX}earth-usgs-imagery`,
    tileUrl:
      "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}",
    maxZoom: 16,
    attribution:
      '<a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a>',
    ellipsoidId: "earth",
  },
] as const;

/**
 * The section a planetary basemap is grouped under in the New Project and
 * Change Basemap pickers. The Moon and Mars keep dedicated sections (they are
 * the most-used bodies and each has several mosaics); every other body is
 * collapsed into a single "other" section so the picker isn't a wall of
 * one-item headings.
 */
export type PlanetaryBasemapSectionId = "moon" | "mars" | "other";

/** A picker section paired with the planetary basemaps it lists. */
export interface PlanetaryBasemapGroup {
  id: PlanetaryBasemapSectionId;
  basemaps: readonly PlanetaryBasemap[];
}

// Bodies that get their own picker section. Earth is excluded entirely (its
// basemaps live in the OpenFreeMap/Protomaps picker); everything else lands in
// "other".
const DEDICATED_SECTION_BODIES: readonly EllipsoidId[] = ["moon", "mars"];

/**
 * {@link PLANETARY_BASEMAPS} grouped for the pickers: one section each for the
 * Moon and Mars, then a single "Other celestial bodies" section for the rest,
 * in {@link PLANETARY_BASEMAPS} order (grouped by body). Empty sections are
 * dropped.
 */
export const PLANETARY_BASEMAP_GROUPS: readonly PlanetaryBasemapGroup[] = (
  [
    { id: "moon", ellipsoidId: "moon" },
    { id: "mars", ellipsoidId: "mars" },
    { id: "other", ellipsoidId: null },
  ] as const
)
  .map(({ id, ellipsoidId }) => {
    const basemaps = PLANETARY_BASEMAPS.filter((b) =>
      ellipsoidId
        ? b.ellipsoidId === ellipsoidId
        : b.ellipsoidId !== "earth" && !DEDICATED_SECTION_BODIES.includes(b.ellipsoidId),
    );
    // The combined "other" section spans many bodies, so order it alphabetically
    // by body name; a stable sort keeps each body's basemaps grouped together.
    return {
      id,
      basemaps:
        id === "other"
          ? [...basemaps].sort((a, b) =>
              getEllipsoid(a.ellipsoidId).name.localeCompare(getEllipsoid(b.ellipsoidId).name),
            )
          : basemaps,
    };
  })
  .filter((group) => group.basemaps.length > 0);

// Basemap ids the OpenPlanetaryMap migration renamed or dropped, mapped to the
// nearest current basemap. Lets a project saved before the migration keep a
// planetary basemap (instead of falling back to Earth) the next time it opens:
// the two OPM composites kept their exact tiles under new ids, Viking maps to
// the equivalent OPM mosaic, and the retired LRO imagery maps to the flagship
// Moon basemap.
const LEGACY_PLANETARY_BASEMAP_IDS: Record<string, string> = {
  "mars-opm": "mars-basemap-v0-2",
  "moon-opm": "moon-basemap-v0-1",
  "mars-viking": "mars-viking-mdim21",
  "moon-lroc": "moon-basemap-v0-1",
};

/** Resolve a `geolibre://basemap/<id>` sentinel to its planetary basemap. */
export function getPlanetaryBasemapByStyleUrl(
  styleUrl: string | undefined,
): PlanetaryBasemap | undefined {
  if (!styleUrl?.startsWith(PLANETARY_BASEMAP_SENTINEL_PREFIX)) return undefined;
  const id = styleUrl.slice(PLANETARY_BASEMAP_SENTINEL_PREFIX.length);
  const resolvedId = Object.prototype.hasOwnProperty.call(LEGACY_PLANETARY_BASEMAP_IDS, id)
    ? LEGACY_PLANETARY_BASEMAP_IDS[id]
    : id;
  return PLANETARY_BASEMAPS.find((b) => b.id === resolvedId);
}

/** Look a planetary basemap up by its stable id. */
export function getPlanetaryBasemapById(id: string): PlanetaryBasemap | undefined {
  return PLANETARY_BASEMAPS.find((b) => b.id === id);
}

/**
 * The celestial bodies offered by the Layers-panel planet switcher, in menu
 * order (like Google Earth's planet dropdown). Each body is paired with the
 * basemap the switcher applies for it — USGS satellite imagery for Earth, the
 * OpenPlanetaryMap Hillshaded Albedo mosaic for the Moon, and the OpenPlanetaryMap
 * Viking mosaic for Mars.
 */
export const PLANET_SWITCHER_OPTIONS = [
  // The three most-used bodies lead; the rest follow alphabetically.
  { ellipsoidId: "earth", basemapId: "earth-usgs-imagery" },
  { ellipsoidId: "moon", basemapId: "moon-hillshaded-albedo" },
  { ellipsoidId: "mars", basemapId: "mars-viking-mdim21" },
  { ellipsoidId: "callisto", basemapId: "callisto-galileo-voyager" },
  { ellipsoidId: "charon", basemapId: "charon-mosaic" },
  { ellipsoidId: "europa", basemapId: "europa-galileo-voyager" },
  { ellipsoidId: "ganymede", basemapId: "ganymede-galileo-voyager" },
  { ellipsoidId: "io", basemapId: "io-galileo-color" },
  { ellipsoidId: "mercury", basemapId: "mercury-messenger-color" },
  { ellipsoidId: "pluto", basemapId: "pluto-mosaic" },
  { ellipsoidId: "titan", basemapId: "titan-cassini" },
  { ellipsoidId: "venus", basemapId: "venus-magellan-color" },
] as const satisfies readonly {
  ellipsoidId: EllipsoidId;
  basemapId: string;
}[];
