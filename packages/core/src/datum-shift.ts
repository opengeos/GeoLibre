/**
 * Datum shifts (proj4 `+towgs84` Helmert parameters) for coordinate systems
 * whose datum is not WGS84-compatible, by EPSG code.
 *
 * The offline EPSG tables GeoLibre resolves codes with
 * (`geotiff-geokeys-to-proj4`) leave the shift out for many national grids, and
 * epsg.io's PROJJSON for a projected CRS carries no transformation either, so
 * proj4 would treat those datums as WGS84 and place data tens to hundreds of
 * metres off (about 100 m for the British National Grid). The parameters are
 * EPSG's (the transformation epsg.io's proj4 strings use), within a few
 * metres of PROJ's best transformation for each (15 m for the NAD27 mean);
 * grid-based transformations (OSTN15, NTv2, NADCON) are finer but need grid
 * files proj4 does not ship. Datums the tables already shift (ED50, AGD66,
 * AGD84, Tokyo, NZGD49, TM75 and others) are not listed.
 */

/** Transformation method used by a bundled datum shift. */
export type DatumShiftMethod = "helmert-3" | "helmert-7";

/** Metadata describing a bundled datum transformation approximation. */
export interface DatumShiftInfo {
  /** Datum name, for the record. */
  datum: string;
  /** Transformation method (3-parameter translation or 7-parameter Helmert). */
  method: DatumShiftMethod;
  /** Human-readable name of the Helmert / geocentric translation operation. */
  operationName: string;
  /** Optional EPSG transformation code (e.g. "EPSG:1314"). */
  operationCode?: string;
  /** Known accuracy of this approximation in metres, or null when area-dependent/unknown. */
  accuracyMeters: number | null;
  /** Higher-accuracy grid transformation unavailable in the browser runtime, if any. */
  preferredGrid?: string;
  /** proj4 `+towgs84` parameter list. */
  towgs84: string;
}

interface DatumShift extends DatumShiftInfo {
  /** Known accuracy in metres only when the data extent is verified inside the operation's area of use. */
  areaAccuracyMeters?: number;
  /** EPSG datum codes (`GeogGeodeticDatumGeoKey`). */
  datums: number[];
  /**
   * The datum's names in a WKT `.prj`, without ESRI's `D_` prefix: the ESRI
   * name, and the OGC one where it differs. Matched ignoring case.
   */
  names: string[];
  /** EPSG geographic and projected CRS codes on the datum. */
  crs: number[];
}

/** Inclusive ranges of codes, as a list. */
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const SHIFTS: DatumShift[] = [
  {
    datum: "OSGB 1936",
    method: "helmert-7",
    operationName: "OSGB36 to WGS 84 (6) (7-parameter Helmert)",
    operationCode: "EPSG:1314",
    accuracyMeters: 2,
    preferredGrid: "OSTN15",
    datums: [6277],
    names: ["OSGB_1936", "Ordnance_Survey_of_Great_Britain_1936"],
    crs: [4277, 27700],
    towgs84: "446.448,-125.157,542.06,0.15,0.247,0.842,-20.489",
  },
  {
    datum: "TM65 (Ireland)",
    method: "helmert-7",
    operationName: "TM65 to WGS 84 (2) (7-parameter Helmert)",
    operationCode: "EPSG:1641",
    accuracyMeters: 1,
    preferredGrid: "NTv2",
    datums: [6299],
    names: ["TM65"],
    crs: [4299, 29902],
    towgs84: "482.5,-130.6,564.6,-1.042,-0.214,-0.631,8.15",
  },
  {
    datum: "DHDN",
    method: "helmert-7",
    operationName: "DHDN to WGS 84 (2) (7-parameter Helmert)",
    operationCode: "EPSG:1777",
    accuracyMeters: 3,
    preferredGrid: "BETA2007",
    datums: [6314],
    names: ["Deutsches_Hauptdreiecksnetz"],
    // 5676-5679: the Gauss-Kruger zones 2 to 5 with east-north axes.
    crs: [4314, 3068, ...range(31466, 31469), ...range(5676, 5679)],
    towgs84: "598.1,73.7,418.2,0.202,0.045,-2.455,6.7",
  },
  {
    datum: "Amersfoort",
    method: "helmert-7",
    operationName: "Amersfoort to WGS 84 (4) (7-parameter Helmert)",
    operationCode: "EPSG:4833",
    accuracyMeters: 1.5,
    preferredGrid: "RDTRANS",
    datums: [6289],
    names: ["Amersfoort"],
    crs: [4289, 28991, 28992],
    towgs84: "565.417,50.3319,465.552,-0.398957,0.343988,-1.8774,4.0725",
  },
  {
    datum: "CH1903",
    method: "helmert-3",
    operationName: "CH1903 to WGS 84 (3-parameter geocentric translation)",
    accuracyMeters: 1.5,
    preferredGrid: "CHENyx06",
    datums: [6149],
    names: ["CH1903"],
    crs: [4149, 21781, 21782],
    towgs84: "674.4,15.1,405.3,0,0,0,0",
  },
  {
    datum: "CH1903+",
    method: "helmert-3",
    operationName: "CH1903+ to WGS 84 (1) (3-parameter geocentric translation)",
    operationCode: "EPSG:1676",
    accuracyMeters: 1,
    preferredGrid: "CHENyx06",
    datums: [6150],
    names: ["CH1903+"],
    crs: [4150, 2056],
    towgs84: "674.374,15.056,405.346,0,0,0,0",
  },
  {
    datum: "Belge 1972",
    method: "helmert-7",
    operationName: "BD72 to WGS 84 (3) (7-parameter Helmert)",
    operationCode: "EPSG:15929",
    accuracyMeters: 1,
    preferredGrid: "BD72LB72",
    datums: [6313],
    names: ["Belge_1972", "Reseau_National_Belge_1972"],
    crs: [4313, 31300, 31370],
    towgs84: "-106.8686,52.2978,-103.7239,0.3366,-0.457,1.8422,-1.2747",
  },
  {
    datum: "S-JTSK",
    method: "helmert-7",
    operationName: "S-JTSK to WGS 84 (5) (7-parameter Helmert, Czechia parameters)",
    operationCode: "EPSG:5239",
    // EPSG:5239 is 1 m in Czechia, but EPSG:5514 also spans Slovakia (where it
    // differs by up to ~3 m from Slovakia's EPSG:4836). Without verifying feature
    // extent is inside Czechia, keep overall accuracy unknown so Slovak data warns.
    accuracyMeters: null,
    datums: [6156],
    names: ["S_JTSK", "System_of_the_Unified_Trigonometrical_Cadastral_Network"],
    crs: [4156, 5514],
    // EPSG:5239 (S-JTSK to WGS 84 (5), 1 m, Czechia), written in the position
    // vector convention +towgs84 expects (its coordinate-frame rotations negated).
    // The datum also covers Slovakia, where it stays within 3 m of Slovakia's own
    // EPSG:4836. The Czechoslovakia-wide EPSG:15965 (589,76,480) is 3 to 15 m
    // from the national operation at the points checked (10 m in Prague, 15 m in Cheb).
    towgs84: "572.213,85.334,461.94,4.9732,1.529,5.2484,3.5378",
  },
  {
    datum: "Monte Mario",
    method: "helmert-7",
    operationName: "Monte Mario to WGS 84 (4) (7-parameter Helmert)",
    operationCode: "EPSG:1660",
    accuracyMeters: 4,
    preferredGrid: "IGM",
    datums: [6265],
    names: ["Monte_Mario"],
    // 5659: TM Emilia-Romagna, the region's own grid.
    crs: [4265, 3003, 3004, 5659],
    towgs84: "-104.1,-49.1,-9.9,0.971,-2.917,0.714,-11.68",
  },
  {
    datum: "HD72",
    method: "helmert-3",
    operationName: "HD72 to WGS 84 (4) (3-parameter geocentric translation)",
    operationCode: "EPSG:1242",
    accuracyMeters: 1,
    preferredGrid: "EHT",
    datums: [6237],
    names: ["Hungarian_1972", "Hungarian_Datum_1972"],
    crs: [4237, 23700],
    towgs84: "52.17,-71.82,-14.9,0,0,0,0",
  },
  {
    datum: "GGRS87",
    method: "helmert-3",
    operationName: "GGRS87 to WGS 84 (1) (3-parameter geocentric translation)",
    operationCode: "EPSG:1272",
    accuracyMeters: 1,
    datums: [6121],
    names: ["GGRS_1987", "Greek_Geodetic_Reference_System_1987"],
    crs: [4121, 2100],
    towgs84: "-199.87,74.79,246.62,0,0,0,0",
  },
  {
    datum: "Hong Kong 1980",
    method: "helmert-7",
    operationName: "Hong Kong 1980 to WGS 84 (1) (7-parameter Helmert)",
    operationCode: "EPSG:1825",
    accuracyMeters: 1,
    datums: [6611],
    names: ["Hong_Kong_1980"],
    crs: [4611, 2326],
    towgs84: "-162.619,-276.959,-161.764,0.067753,-2.24365,-1.15883,-1.09425",
  },
  {
    // The Israeli TM Grid on either datum. EPSG's "Israel 1993 to WGS 84 (2)"
    // (EPSG:9676, coordinate frame, 0.5 m) and "WGS 84 to IG05/12 Intermediate
    // CRS" (EPSG:9189, its exact inverse, 0.1 m) are the same 7 parameters,
    // written here in proj4's position-vector signs. Not IG05 (6984), a
    // different datum.
    datum: "Israel 1993 / IG05/12 Intermediate",
    method: "helmert-7",
    operationName: "Israel 1993 to WGS 84 (2) (7-parameter Helmert)",
    operationCode: "EPSG:9676",
    accuracyMeters: 0.5,
    datums: [6141, 1144],
    names: ["Israel", "Israel_1993", "IG05(2012)_Intermediate_Datum", "IG05_12_Intermediate_Datum"],
    crs: [4141, 2039, 6990, 6991],
    towgs84: "23.772,17.49,17.859,-0.3132,-1.85274,1.67299,-5.4262",
  },
  {
    // A conterminous-US mean, so only the UTM zones over it (10 N to 19 N),
    // not the geographic CRS or the datum, which span all of North America.
    // Because UTM zones also cover Canada (for example EPSG:26717 includes
    // Ontario), default accuracy is unknown unless the data extent is verified
    // inside CONUS (areaAccuracyMeters: 10).
    datum: "NAD27 (conterminous US mean)",
    method: "helmert-3",
    operationName: "NAD27 to WGS 84 (4) (3-parameter CONUS mean)",
    operationCode: "EPSG:1173",
    accuracyMeters: null,
    areaAccuracyMeters: 10,
    preferredGrid: "NADCON",
    datums: [],
    names: [],
    crs: range(26710, 26719),
    towgs84: "-8,160,176,0,0,0,0",
  },
];

const BY_CRS = new Map<number, DatumShift>();
const BY_DATUM = new Map<number, DatumShift>();
const BY_NAME = new Map<string, DatumShift>();
for (const shift of SHIFTS) {
  for (const code of shift.crs) BY_CRS.set(code, shift);
  for (const code of shift.datums) BY_DATUM.set(code, shift);
  for (const name of shift.names) BY_NAME.set(name.toLowerCase(), shift);
}

function toDatumShiftInfo(
  shift: DatumShift,
  options?: { extentInOperationArea?: boolean },
): DatumShiftInfo {
  const accuracyMeters =
    options?.extentInOperationArea === true && shift.areaAccuracyMeters !== undefined
      ? shift.areaAccuracyMeters
      : shift.accuracyMeters;
  return {
    datum: shift.datum,
    method: shift.method,
    operationName: shift.operationName,
    ...(shift.operationCode ? { operationCode: shift.operationCode } : {}),
    accuracyMeters,
    ...(shift.preferredGrid ? { preferredGrid: shift.preferredGrid } : {}),
    towgs84: shift.towgs84,
  };
}

/**
 * Full operation metadata for a bundled datum shift by EPSG CRS or datum code,
 * or null when the code is not one whose shift GeoLibre adds.
 *
 * @param crs An EPSG geographic or projected CRS code.
 * @param datum An EPSG datum code, used when the CRS code is unknown.
 * @param options Optional area-of-use verification flags.
 */
export function datumShiftInfoFor(
  crs: number | null | undefined,
  datum?: number | null,
  options?: { extentInOperationArea?: boolean },
): DatumShiftInfo | null {
  const shift =
    (crs != null ? BY_CRS.get(crs) : undefined) ??
    (datum != null ? BY_DATUM.get(datum) : undefined);
  return shift ? toDatumShiftInfo(shift, options) : null;
}

/**
 * Full operation metadata for a bundled datum shift matched from a WKT 1 CRS
 * datum name (bracketed or parenthesized), or null when the datum is not in
 * GeoLibre's shift table.
 *
 * @param wkt A WKT 1 CRS string, as in a `.prj` file.
 */
export function datumShiftInfoForWkt(wkt: string): DatumShiftInfo | null {
  const datumName = extractWktDatumName(wkt);
  const shift = datumName ? BY_NAME.get(datumName.replace(/^D_/i, "").toLowerCase()) : undefined;
  return shift ? toDatumShiftInfo(shift) : null;
}

/**
 * The `+towgs84` parameters for an EPSG CRS or datum code, or null when the
 * code is not one whose shift GeoLibre adds.
 *
 * @param crs An EPSG geographic or projected CRS code.
 * @param datum An EPSG datum code, used when the CRS code is unknown.
 */
export function datumShiftFor(
  crs: number | null | undefined,
  datum?: number | null,
): string | null {
  return datumShiftInfoFor(crs, datum)?.towgs84 ?? null;
}

/**
 * Definitions the EPSG tables get wrong, replaced whole, by CRS code. EPSG:31300
 * (Belge Lambert 72) uses Lambert Conic Conformal (2SP Belgium), which rotates the
 * grid by 29.2985" (EPSG Guidance Note 7-2, §1.3.1.4). proj4 has no such method and
 * the tables give a plain LCC 2SP, about 745 m off. EPSG:31370 is the same grid
 * written as a plain LCC 2SP, so its parameters (from the same tables) stand in.
 */
const REPLACED = new Map<number, string>([
  [
    31300,
    "+proj=lcc +lat_0=90 +lon_0=4.367486666667 +lat_1=51.166667233333 +lat_2=49.8333339 +x_0=150000.013 +y_0=5400088.438 +ellps=intl +a=6378388 +b=6356911.9461279465 +pm=0 +no_defs",
  ],
]);

/** GeoTIFF's "user-defined" geokey value. */
const USER_DEFINED = 32767;

/** A geokey's numeric value, or null for a missing or user-defined one. */
function keyCode(value: unknown): number | null {
  const code = Number(value);
  return Number.isInteger(code) && code > 0 && code !== USER_DEFINED ? code : null;
}

/**
 * Add the datum shift to a proj4 definition built for an EPSG CRS (or from a
 * GeoTIFF's geokeys), when the definition has none and the CRS is one whose
 * shift is known; a definition the tables get wrong (see `REPLACED`) is replaced
 * first. A definition that already names a datum transformation (`+towgs84`,
 * `+datum=`, `+nadgrids=`) is returned unchanged.
 *
 * @param definition A proj4 definition string.
 * @param crs The EPSG CRS code it was built for.
 * @param datum The EPSG datum code, for a user-defined CRS.
 */
export function withDatumShift(
  definition: string,
  crs: number | null | undefined,
  datum?: number | null,
): string {
  if (/\+(towgs84|datum|nadgrids)=/.test(definition)) return definition;
  const base = (crs != null ? REPLACED.get(crs) : undefined) ?? definition;
  const shift = datumShiftFor(crs, datum);
  return shift ? `${base.trim()} +towgs84=${shift}` : base;
}

/**
 * Normalize a proj4 definition for GeoLibre's east-first `[x, y]` coordinate
 * convention by stripping any `+axis=` override and injecting missing datum
 * shift parameters for known EPSG codes.
 */
export function normalizeProj4Definition(raw: string, epsgCode?: number | null): string {
  const cleaned = raw.replace(/\+axis=\w+\s*/g, "").trim();
  return epsgCode != null ? withDatumShift(cleaned, epsgCode) : cleaned;
}

/**
 * Add the datum shift to a proj4 definition built from GeoTIFF geokeys, from
 * the projected or geographic CRS code, else the datum code.
 *
 * @param definition The proj4 definition built from `geoKeys`.
 * @param geoKeys The GeoTIFF's geokeys (geotiff.js names).
 */
export function withGeoKeysDatumShift(
  definition: string,
  geoKeys: Record<string, unknown> | null | undefined,
): string {
  if (!geoKeys) return definition;
  const crs =
    keyCode(geoKeys.ProjectedCSTypeGeoKey) ??
    keyCode(geoKeys.ProjectedCRSGeoKey) ??
    keyCode(geoKeys.GeographicTypeGeoKey) ??
    keyCode(geoKeys.GeodeticCRSGeoKey);
  const datum = keyCode(geoKeys.GeogGeodeticDatumGeoKey) ?? keyCode(geoKeys.GeodeticDatumGeoKey);
  return withDatumShift(definition, crs, datum);
}

/** Advance past a WKT double-quoted string (handling doubled `""` quotes). */
export function skipWktQuotedString(text: string, quoteIndex: number): number {
  let i = quoteIndex + 1;
  while (i < text.length) {
    if (text[i] === '"') {
      if (text[i + 1] === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

export interface WktNodeMatch {
  keywordStart: number;
  openIndex: number;
  openDelim: "[" | "(";
}

/** Find the first unquoted WKT node matching `keyword` followed by `[` or `(`. */
export function findWktNode(text: string, keyword: string, startIndex = 0): WktNodeMatch | null {
  const upperKeyword = keyword.toUpperCase();
  const kLen = upperKeyword.length;
  let i = startIndex;
  while (i < text.length) {
    if (text[i] === '"') {
      i = skipWktQuotedString(text, i);
      continue;
    }
    if (
      i + kLen <= text.length &&
      !isWordChar(text[i - 1]) &&
      text.slice(i, i + kLen).toUpperCase() === upperKeyword &&
      !isWordChar(text[i + kLen])
    ) {
      let j = i + kLen;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === "[" || text[j] === "(") {
        return { keywordStart: i, openIndex: j, openDelim: text[j] as "[" | "(" };
      }
    }
    i += 1;
  }
  return null;
}

/** Return the inner body text of the first unquoted WKT node matching `keyword`, or null. */
export function extractWktNodeContent(wkt: string, keyword: string): string | null {
  const node = findWktNode(wkt, keyword);
  if (!node) return null;
  const end = closingBracket(wkt, node.openIndex);
  if (end < 0) return null;
  return wkt.slice(node.openIndex + 1, end - 1);
}

/** Return the first quoted string argument of the first unquoted WKT node matching `keyword`. */
export function extractWktFirstQuotedString(wkt: string, keyword: string): string | null {
  const node = findWktNode(wkt, keyword);
  if (!node) return null;
  let i = node.openIndex + 1;
  while (i < wkt.length && /\s/.test(wkt[i])) i += 1;
  if (wkt[i] !== '"') return null;
  const end = skipWktQuotedString(wkt, i);
  if (end <= i + 1 || wkt[end - 1] !== '"') return null;
  return wkt.slice(i + 1, end - 1).replace(/""/g, '"');
}

function extractWktDatumName(wkt: string): string | null {
  return extractWktFirstQuotedString(wkt, "DATUM");
}

/** The index just past the bracketed/parenthesized node that opens at `open`, or -1. */
export function closingBracket(text: string, open: number): number {
  const openChar = text[open];
  const closeChar = openChar === "(" ? ")" : "]";
  let depth = 0;
  let i = open;
  while (i < text.length) {
    if (text[i] === '"') {
      i = skipWktQuotedString(text, i);
      continue;
    }
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Add the datum shift to a WKT 1 CRS (a shapefile's `.prj`) whose datum is one
 * whose shift is known, as a `TOWGS84` node after the datum's spheroid. An ESRI
 * `.prj` never carries one, and proj4 knows only a few datums by name, so
 * without it most national datums are read as WGS84 and the data lands 70 to
 * 325 m off. WKT that already has a `TOWGS84` is returned unchanged.
 *
 * @param wkt A WKT 1 CRS, as in a `.prj` file.
 */
export function withWktDatumShift(wkt: string): string {
  if (findWktNode(wkt, "TOWGS84")) return wkt;
  const datum = findWktNode(wkt, "DATUM");
  const datumName = datum ? extractWktDatumName(wkt) : null;
  const shift = datumName
    ? BY_NAME.get(datumName.replace(/^D_/i, "").toLowerCase())?.towgs84
    : undefined;
  if (!datum || !shift) return wkt;
  const closeDelim = datum.openDelim === "(" ? ")" : "]";
  const spheroid = findWktNode(wkt, "SPHEROID", datum.openIndex + 1);
  if (!spheroid) return wkt;
  const end = closingBracket(wkt, spheroid.openIndex);
  return end < 0
    ? wkt
    : `${wkt.slice(0, end)},TOWGS84${datum.openDelim}${shift}${closeDelim}${wkt.slice(end)}`;
}

/** The part of `cog-tiler-wasm` the datum-shift hook needs (0.5 and later). */
interface CogTilerCrsHook {
  setSourceCrsResolver?: (
    fn: ((def: string, geoKeys: Record<string, unknown>) => string | null | undefined) | null,
  ) => void;
}

/**
 * Have `cog-tiler-wasm` add the datum shift to each COG's source CRS, so a
 * raster it tiles lands where the rest of GeoLibre puts it. Idempotent; a
 * tiler without the hook is left as it is. WKT definitions are left alone.
 *
 * @param module The imported `cog-tiler-wasm` module.
 */
export function installCogTilerDatumShift(module: CogTilerCrsHook): void {
  module.setSourceCrsResolver?.((def, geoKeys) =>
    def.trimStart().startsWith("+") ? withGeoKeysDatumShift(def, geoKeys) : def,
  );
}
