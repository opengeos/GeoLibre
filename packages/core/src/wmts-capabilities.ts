/**
 * OGC WMTS 1.0.0 GetCapabilities parser, TileMatrixSet math, URL builder, and
 * rendering-engine compatibility evaluator (issue #3980).
 *
 * Pure data/XML module shared by `@geolibre/map` (tile compositing & engine
 * adapters) and `geolibre-desktop` (Add Data -> WMTS discovery UI).
 */

import type { MapCrsTileMatrixSet } from "./map-crs";

/** OGC WMTS standardized rendering pixel size in meters (0.28 mm). */
const OGC_PIXEL_SIZE_METERS = 0.00028;

/** Meters per degree on the WGS84 equator (used for degree-based CRS scale denominators). */
const METERS_PER_DEGREE_WGS84 = 111_319.49079327358;

/** Half-circumference of Web Mercator (EPSG:3857) in meters. */
const WEB_MERCATOR_HALF_EXTENT = 20_037_508.342789244;

/** Standard Web Mercator zoom-0 resolution for 256 px tiles (meters / pixel). */
const WEB_MERCATOR_ZOOM0_RES = (2 * WEB_MERCATOR_HALF_EXTENT) / 256;

/** Standard Web Mercator tile matrix set in MapLibre's {@link MapCrsTileMatrixSet} shape. */
export const WEB_MERCATOR_TILE_MATRIX_SET: MapCrsTileMatrixSet = {
  origin: [-WEB_MERCATOR_HALF_EXTENT, WEB_MERCATOR_HALF_EXTENT],
  extentAtZoom0: 2 * WEB_MERCATOR_HALF_EXTENT,
};

/** One zoom level (TileMatrix) advertised inside a WMTS TileMatrixSet. */
export interface WmtsTileMatrix {
  identifier: string;
  scaleDenominator: number;
  /** Ground resolution in CRS units per pixel. */
  resolution: number;
  /** Top-left origin `[x, y]` in CRS axis order (easting/lon, northing/lat). */
  topLeftCorner: [number, number];
  tileWidth: number;
  tileHeight: number;
  matrixWidth: number;
  matrixHeight: number;
}

/** Optional per-layer valid row/column bounds for a single TileMatrix. */
export interface WmtsTileMatrixLimit {
  tileMatrix: string;
  minTileRow: number;
  maxTileRow: number;
  minTileCol: number;
  maxTileCol: number;
}

/** A WMTS TileMatrixSet parsed from GetCapabilities. */
export interface WmtsTileMatrixSet {
  identifier: string;
  title?: string;
  supportedCrs: string;
  /** Normalized `"EPSG:NNNN"` code when recognized, or `null` for non-EPSG URIs. */
  epsgCode: string | null;
  wellKnownScaleSet?: string;
  tileMatrices: WmtsTileMatrix[];
}

/** Link from a WMTS layer to a TileMatrixSet, with optional row/col limits. */
export interface WmtsTileMatrixSetLink {
  tileMatrixSet: string;
  limits?: WmtsTileMatrixLimit[];
}

/** Style advertised for a WMTS layer. */
export interface WmtsStyleOption {
  identifier: string;
  title: string;
  isDefault: boolean;
}

/** Extra dimension (e.g. `Time` with default `current` on swisstopo). */
export interface WmtsDimensionOption {
  identifier: string;
  title?: string;
  defaultValue?: string;
  values: string[];
}

/** RESTful `<ResourceURL resourceType="tile">` template entry. */
export interface WmtsResourceUrl {
  format: string;
  resourceType: string;
  template: string;
}

/** One layer advertised in WMTS `<Contents>`. */
export interface WmtsLayerOption {
  identifier: string;
  title: string;
  abstract?: string;
  styles: WmtsStyleOption[];
  formats: string[];
  dimensions: WmtsDimensionOption[];
  tileMatrixSetLinks: WmtsTileMatrixSetLink[];
  resourceUrls: WmtsResourceUrl[];
  wgs84Bbox?: [number, number, number, number];
}

/** Parsed WMTS GetCapabilities document. */
export interface WmtsCapabilities {
  version: string;
  serviceTitle?: string;
  /** Advertised KVP `GetTile` HTTP GET endpoint, if present. */
  kvpGetTileUrl?: string;
  layers: WmtsLayerOption[];
  tileMatrixSets: Record<string, WmtsTileMatrixSet>;
}

/**
 * Persisted WMTS TileMatrixSet configuration attached to `layer.source.wmts`
 * so renderers can compute exact tile indices, origins, and limits without
 * re-fetching GetCapabilities.
 */
export interface WmtsLayerConfig {
  capabilitiesUrl?: string;
  layer: string;
  style: string;
  format: string;
  tileMatrixSetId: string;
  crs: string;
  epsgCode: string | null;
  requestEncoding: "RESTful" | "KVP";
  /** Tile URL template containing `{TileMatrix}`, `{TileRow}`, `{TileCol}`. */
  tileUrlTemplate: string;
  kvpBaseUrl?: string;
  dimensions?: Record<string, string>;
  tileWidth: number;
  tileHeight: number;
  tileMatrices: WmtsTileMatrix[];
  limits?: WmtsTileMatrixLimit[];
  wgs84Bbox?: [number, number, number, number];
}

export interface WmtsLayerSelection {
  layerId: string;
  styleId?: string;
  format?: string;
  tileMatrixSetId: string;
  dimensions?: Record<string, string>;
  capabilitiesUrl?: string;
  /** Prefer KVP even when a RESTful ResourceURL is available. */
  preferKvp?: boolean;
}

export interface WmtsPlannedTile {
  row: number;
  col: number;
  url: string;
  /** Tile extent `[minX, minY, maxX, maxY]` in the TileMatrixSet's CRS units. */
  bbox: [number, number, number, number];
}

export interface WmtsTilePlan {
  matrix: WmtsTileMatrix;
  tiles: WmtsPlannedTile[];
}

export type WmtsCompatibilityStatus = "supported" | "needs-map-crs" | "unsupported";

export interface WmtsCompatibilityResult {
  status: WmtsCompatibilityStatus;
  epsgCode: string | null;
  /** Target EPSG code the user should switch to when `status === "needs-map-crs"`. */
  requiredCrs?: string;
  /** Short machine-readable reason code for localized UI copy. */
  reason:
    | "compatible"
    | "switch-maplibre-crs"
    | "switch-arcgis-crs"
    | "cesium-projected-unsupported"
    | "mapbox-custom-tms-unsupported"
    | "unknown-crs";
}

export interface WmtsEngineContext {
  engine: "maplibre" | "mapbox" | "arcgis" | "cesium";
  /** Active MapLibre map CRS code (e.g. `"EPSG:2056"`), or `null` for default Web Mercator. */
  mapCrs: string | null;
  /** Active ArcGIS spatial reference WKID (e.g. `2056`), or `null` for default Web Mercator. */
  arcgisWkid: number | null;
}

const WMTS_KVP_OPERATION_PARAMS = new Set([
  "service",
  "request",
  "version",
  "layer",
  "style",
  "format",
  "tilematrixset",
  "tilematrix",
  "tilerow",
  "tilecol",
]);

/**
 * Normalize an OGC CRS URN/URI/code string to an uppercase `"EPSG:NNNN"` code
 * when possible (e.g. `"urn:ogc:def:crs:EPSG::2056"` -> `"EPSG:2056"`).
 */
export function normalizeWmtsCrs(rawCrs: string): string | null {
  const trimmed = rawCrs.trim();
  if (!trimmed) return null;
  if (/^crs:?84$/i.test(trimmed) || /:crs84$/i.test(trimmed) || /\/CRS84$/i.test(trimmed)) {
    return "EPSG:4326";
  }
  const match =
    /epsg(?:::|:[^:]*:|\/[^/]*\/)(\d+)$/i.exec(trimmed) ?? /^epsg:(\d+)$/i.exec(trimmed);
  if (!match) return null;
  const code = Number.parseInt(match[1], 10);
  if (!Number.isFinite(code)) return null;
  if (code === 900913 || code === 102100 || code === 102113) return "EPSG:3857";
  return `EPSG:${code}`;
}

function isGeographicCrs(rawCrs: string, epsgCode: string | null): boolean {
  if (epsgCode === "EPSG:4326" || epsgCode === "EPSG:4258") return true;
  return /crs:?84/i.test(rawCrs);
}

function isLatLonAxisOrder(rawCrs: string, epsgCode: string | null): boolean {
  if (epsgCode !== "EPSG:4326" && epsgCode !== "EPSG:4258") return false;
  // OGC CRS84 is always lon/lat; EPSG:4326 and EPSG:4258 follow EPSG lat/lon order.
  return !/crs:?84/i.test(rawCrs);
}

/**
 * Convert an OGC WMTS `ScaleDenominator` into ground resolution (CRS units per pixel).
 */
export function scaleDenominatorToResolution(
  scaleDenominator: number,
  geographic: boolean,
): number {
  const metersPerPixel = scaleDenominator * OGC_PIXEL_SIZE_METERS;
  return geographic ? metersPerPixel / METERS_PER_DEGREE_WGS84 : metersPerPixel;
}

/**
 * Build a WMTS `GetCapabilities` request URL from either a RESTful capabilities
 * document URL (e.g. `.../WMTSCapabilities.xml` or `.../1.0.0/WMTSCapabilities.xml`)
 * or a KVP service endpoint.
 */
export function createWmtsGetCapabilitiesUrl(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathLower = parsed.pathname.toLowerCase();
    // Static / RESTful capabilities documents (e.g. swisstopo WMTSCapabilities.2056.xml)
    // must be fetched as-is without appending KVP query parameters that some CDNs reject.
    if (pathLower.endsWith(".xml") || pathLower.includes("wmtscapabilities")) {
      return parsed.toString();
    }
    const existingKeys = [...parsed.searchParams.keys()];
    for (const key of existingKeys) {
      if (WMTS_KVP_OPERATION_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.set("SERVICE", "WMTS");
    parsed.searchParams.set("REQUEST", "GetCapabilities");
    parsed.searchParams.set("VERSION", "1.0.0");
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

function stripNs(name: string): string {
  const idx = name.indexOf(":");
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function directChildrenByLocalName(parent: Element, localName: string): Element[] {
  const results: Element[] = [];
  const target = localName.toLowerCase();
  const children = parent.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (stripNs(child.localName || child.tagName) === target) results.push(child);
  }
  return results;
}

function firstDirectChildText(parent: Element, localName: string): string | undefined {
  const match = directChildrenByLocalName(parent, localName)[0];
  const text = match?.textContent?.trim();
  return text ? text : undefined;
}

function getAttrIgnoreNamespace(el: Element, attrLocalName: string): string | undefined {
  const target = attrLocalName.toLowerCase();
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (stripNs(attr.localName || attr.name) === target) return attr.value;
  }
  return undefined;
}

function parseNumberPair(text: string | undefined): [number, number] | null {
  if (!text) return null;
  const parts = text.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return [a, b];
}

function parseWgs84Bbox(layerEl: Element): [number, number, number, number] | undefined {
  const boxEl = directChildrenByLocalName(layerEl, "WGS84BoundingBox")[0];
  if (!boxEl) return undefined;
  const lower = parseNumberPair(firstDirectChildText(boxEl, "LowerCorner"));
  const upper = parseNumberPair(firstDirectChildText(boxEl, "UpperCorner"));
  if (!lower || !upper) return undefined;
  const [west, south] = lower;
  const [east, north] = upper;
  if (west >= east || south >= north) return undefined;
  return [west, south, east, north];
}

function parseKvpGetTileUrl(root: Element): string | undefined {
  const ops = directChildrenByLocalName(root, "OperationsMetadata")[0];
  if (!ops) return undefined;
  for (const op of directChildrenByLocalName(ops, "Operation")) {
    if ((getAttrIgnoreNamespace(op, "name") ?? "").toLowerCase() !== "gettile") continue;
    let unconstrainedHref: string | undefined;
    for (const dcp of directChildrenByLocalName(op, "DCP")) {
      for (const http of directChildrenByLocalName(dcp, "HTTP")) {
        for (const get of directChildrenByLocalName(http, "Get")) {
          const href = getAttrIgnoreNamespace(get, "href")?.trim();
          if (!href) continue;
          const encodingConstraints = directChildrenByLocalName(get, "Constraint").filter(
            (constraint) =>
              (getAttrIgnoreNamespace(constraint, "name") ?? "").toLowerCase() === "getencoding",
          );
          if (encodingConstraints.length === 0) {
            // No GetEncoding restriction: eligible as KVP fallback if no explicit KVP binding exists.
            unconstrainedHref ??= href;
            continue;
          }
          const allowsKvp = encodingConstraints.some((constraint) => {
            const allowed = directChildrenByLocalName(constraint, "AllowedValues")[0];
            if (!allowed) return false;
            return directChildrenByLocalName(allowed, "Value").some(
              (val) => (val.textContent ?? "").trim().toUpperCase() === "KVP",
            );
          });
          if (allowsKvp) return href;
          // Explicitly restricted (e.g. REST-only): never treat as a KVP endpoint.
        }
      }
    }
    if (unconstrainedHref) return unconstrainedHref;
  }
  return undefined;
}

/**
 * Parse an OGC WMTS 1.0.0 `GetCapabilities` XML document into layers, styles,
 * formats, dimensions, RESTful ResourceURLs, KVP endpoints, and TileMatrixSets.
 */
export function parseWmtsCapabilities(xmlText: string): WmtsCapabilities {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const root = doc.documentElement;
  if (!root || (root.localName || root.tagName).toLowerCase() === "parsererror") {
    throw new Error("Could not parse WMTS GetCapabilities XML.");
  }
  const rootName = stripNs(root.localName || root.tagName);
  if (rootName === "exceptionreport") {
    const exceptionText =
      root.getElementsByTagNameNS("*", "ExceptionText")[0]?.textContent?.trim() ??
      "The WMTS service returned an error.";
    throw new Error(exceptionText);
  }

  const version = getAttrIgnoreNamespace(root, "version") ?? "1.0.0";
  const serviceId = directChildrenByLocalName(root, "ServiceIdentification")[0];
  const serviceTitle = serviceId ? firstDirectChildText(serviceId, "Title") : undefined;
  const kvpGetTileUrl = parseKvpGetTileUrl(root);

  const contents = directChildrenByLocalName(root, "Contents")[0];
  const tileMatrixSets: Record<string, WmtsTileMatrixSet> = {};
  const layers: WmtsLayerOption[] = [];

  if (contents) {
    for (const tmsEl of directChildrenByLocalName(contents, "TileMatrixSet")) {
      const identifier = firstDirectChildText(tmsEl, "Identifier");
      const supportedCrs = firstDirectChildText(tmsEl, "SupportedCRS");
      if (!identifier || !supportedCrs) continue;
      const epsgCode = normalizeWmtsCrs(supportedCrs);
      const geographic = isGeographicCrs(supportedCrs, epsgCode);
      const flipTopLeft = isLatLonAxisOrder(supportedCrs, epsgCode);
      const tileMatrices: WmtsTileMatrix[] = [];

      for (const tmEl of directChildrenByLocalName(tmsEl, "TileMatrix")) {
        const tmId = firstDirectChildText(tmEl, "Identifier");
        const scaleDenominator = Number(firstDirectChildText(tmEl, "ScaleDenominator"));
        const rawCorner = parseNumberPair(firstDirectChildText(tmEl, "TopLeftCorner"));
        const tileWidth = Number.parseInt(firstDirectChildText(tmEl, "TileWidth") ?? "", 10);
        const tileHeight = Number.parseInt(firstDirectChildText(tmEl, "TileHeight") ?? "", 10);
        const matrixWidth = Number.parseInt(firstDirectChildText(tmEl, "MatrixWidth") ?? "", 10);
        const matrixHeight = Number.parseInt(firstDirectChildText(tmEl, "MatrixHeight") ?? "", 10);
        if (
          !tmId ||
          !Number.isFinite(scaleDenominator) ||
          scaleDenominator <= 0 ||
          !rawCorner ||
          !Number.isFinite(tileWidth) ||
          tileWidth <= 0 ||
          !Number.isFinite(tileHeight) ||
          tileHeight <= 0 ||
          !Number.isFinite(matrixWidth) ||
          matrixWidth <= 0 ||
          !Number.isFinite(matrixHeight) ||
          matrixHeight <= 0
        ) {
          continue;
        }
        const topLeftCorner: [number, number] = flipTopLeft
          ? [rawCorner[1], rawCorner[0]]
          : rawCorner;
        tileMatrices.push({
          identifier: tmId,
          scaleDenominator,
          resolution: scaleDenominatorToResolution(scaleDenominator, geographic),
          topLeftCorner,
          tileWidth,
          tileHeight,
          matrixWidth,
          matrixHeight,
        });
      }

      if (tileMatrices.length === 0) continue;
      tileMatrixSets[identifier] = {
        identifier,
        title: firstDirectChildText(tmsEl, "Title"),
        supportedCrs,
        epsgCode,
        wellKnownScaleSet: firstDirectChildText(tmsEl, "WellKnownScaleSet"),
        tileMatrices,
      };
    }

    for (const layerEl of directChildrenByLocalName(contents, "Layer")) {
      const identifier = firstDirectChildText(layerEl, "Identifier");
      if (!identifier) continue;
      const title = firstDirectChildText(layerEl, "Title") ?? identifier;
      const abstract = firstDirectChildText(layerEl, "Abstract");

      const styles: WmtsStyleOption[] = directChildrenByLocalName(layerEl, "Style")
        .map((styleEl) => {
          const styleId = firstDirectChildText(styleEl, "Identifier");
          if (!styleId) return null;
          return {
            identifier: styleId,
            title: firstDirectChildText(styleEl, "Title") ?? styleId,
            isDefault:
              (getAttrIgnoreNamespace(styleEl, "isDefault") ?? "").toLowerCase() === "true",
          };
        })
        .filter((s): s is WmtsStyleOption => s !== null);

      const formats = directChildrenByLocalName(layerEl, "Format")
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);

      const dimensions: WmtsDimensionOption[] = directChildrenByLocalName(layerEl, "Dimension")
        .map((dimEl): WmtsDimensionOption | null => {
          const dimId = firstDirectChildText(dimEl, "Identifier");
          if (!dimId) return null;
          const values = directChildrenByLocalName(dimEl, "Value")
            .map((v) => v.textContent?.trim() ?? "")
            .filter(Boolean);
          const defaultValue = firstDirectChildText(dimEl, "Default") ?? values[0];
          const dimTitle = firstDirectChildText(dimEl, "Title");
          return {
            identifier: dimId,
            ...(dimTitle ? { title: dimTitle } : {}),
            ...(defaultValue ? { defaultValue } : {}),
            values,
          };
        })
        .filter((d): d is WmtsDimensionOption => d !== null);

      const tileMatrixSetLinks: WmtsTileMatrixSetLink[] = directChildrenByLocalName(
        layerEl,
        "TileMatrixSetLink",
      )
        .map((linkEl) => {
          const tmsId = firstDirectChildText(linkEl, "TileMatrixSet");
          if (!tmsId) return null;
          const limitsContainer = directChildrenByLocalName(linkEl, "TileMatrixSetLimits")[0];
          const limits: WmtsTileMatrixLimit[] = limitsContainer
            ? directChildrenByLocalName(limitsContainer, "TileMatrixLimits")
                .map((limEl) => {
                  const tileMatrix = firstDirectChildText(limEl, "TileMatrix");
                  const minTileRow = Number.parseInt(
                    firstDirectChildText(limEl, "MinTileRow") ?? "",
                    10,
                  );
                  const maxTileRow = Number.parseInt(
                    firstDirectChildText(limEl, "MaxTileRow") ?? "",
                    10,
                  );
                  const minTileCol = Number.parseInt(
                    firstDirectChildText(limEl, "MinTileCol") ?? "",
                    10,
                  );
                  const maxTileCol = Number.parseInt(
                    firstDirectChildText(limEl, "MaxTileCol") ?? "",
                    10,
                  );
                  if (
                    !tileMatrix ||
                    !Number.isFinite(minTileRow) ||
                    !Number.isFinite(maxTileRow) ||
                    !Number.isFinite(minTileCol) ||
                    !Number.isFinite(maxTileCol)
                  ) {
                    return null;
                  }
                  return { tileMatrix, minTileRow, maxTileRow, minTileCol, maxTileCol };
                })
                .filter((l): l is WmtsTileMatrixLimit => l !== null)
            : [];
          return {
            tileMatrixSet: tmsId,
            ...(limits.length > 0 ? { limits } : {}),
          };
        })
        .filter((l): l is WmtsTileMatrixSetLink => l !== null);

      const resourceUrls: WmtsResourceUrl[] = directChildrenByLocalName(layerEl, "ResourceURL")
        .map((resEl) => {
          const template = getAttrIgnoreNamespace(resEl, "template")?.trim();
          const format = getAttrIgnoreNamespace(resEl, "format")?.trim() ?? "";
          const resourceType = (
            getAttrIgnoreNamespace(resEl, "resourceType") ?? "tile"
          ).toLowerCase();
          if (!template || resourceType !== "tile") return null;
          return { format, resourceType, template };
        })
        .filter((r): r is WmtsResourceUrl => r !== null);

      layers.push({
        identifier,
        title,
        abstract,
        styles,
        formats,
        dimensions,
        tileMatrixSetLinks,
        resourceUrls,
        wgs84Bbox: parseWgs84Bbox(layerEl),
      });
    }
  }

  return {
    version,
    serviceTitle,
    kvpGetTileUrl,
    layers,
    tileMatrixSets,
  };
}

/**
 * Whether a TileMatrixSet matches the standard Web Mercator quadtree
 * (`EPSG:3857` / `GoogleMapsCompatible`) with contiguous canonical zoom levels
 * (`0..N`), standard dimensions (`2^z x 2^z`), and `256x256` tiles so
 * MapLibre/Mapbox/Cesium can request `{z}/{x}/{y}` directly without re-tiling.
 */
export function isStandardWebMercatorTms(tms: WmtsTileMatrixSet): boolean {
  if (tms.epsgCode !== "EPSG:3857" || tms.tileMatrices.length === 0) return false;
  const zooms: number[] = [];
  for (const matrix of tms.tileMatrices) {
    if (matrix.tileWidth !== 256 || matrix.tileHeight !== 256) return false;
    if (!/^(0|[1-9]\d*)$/.test(matrix.identifier)) return false;
    const z = Number.parseInt(matrix.identifier, 10);
    if (z < 0 || z > 30) return false;
    const expectedDim = 2 ** z;
    if (matrix.matrixWidth !== expectedDim || matrix.matrixHeight !== expectedDim) return false;
    const expectedRes = WEB_MERCATOR_ZOOM0_RES / expectedDim;
    if (Math.abs(matrix.resolution - expectedRes) / expectedRes > 0.01) return false;
    if (
      Math.abs(matrix.topLeftCorner[0] + WEB_MERCATOR_HALF_EXTENT) > 50 ||
      Math.abs(matrix.topLeftCorner[1] - WEB_MERCATOR_HALF_EXTENT) > 50
    ) {
      return false;
    }
    zooms.push(z);
  }
  zooms.sort((a, b) => a - b);
  for (let i = 1; i < zooms.length; i++) {
    if (zooms[i] !== zooms[i - 1] + 1) return false;
  }
  return true;
}

/**
 * Whether all TileMatrices in `tms` share a single origin and tile size, as
 * required by ArcGIS `BaseTileLayer` `tileInfo`.
 */
export function isUniformOriginWmtsTms(tms: WmtsTileMatrixSet): boolean {
  if (tms.tileMatrices.length === 0) return false;
  const first = tms.tileMatrices[0];
  const tol = isGeographicCrs(tms.supportedCrs, tms.epsgCode) ? 1e-4 : 1.0;
  for (const matrix of tms.tileMatrices) {
    if (matrix.tileWidth !== first.tileWidth || matrix.tileHeight !== first.tileHeight) {
      return false;
    }
    if (
      Math.abs(matrix.topLeftCorner[0] - first.topLeftCorner[0]) > tol ||
      Math.abs(matrix.topLeftCorner[1] - first.topLeftCorner[1]) > tol
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Whether `tms` matches Cesium's built-in `WebMercatorTilingScheme` (level 0 =
 * 1x1 global tile over `EPSG:3857`) or `GeographicTilingScheme` (level 0 = 2x1
 * global tiles over `EPSG:4326` from `[-180, 90]`) so `WebMapTileServiceImageryProvider`
 * places tiles at accurate coordinates.
 */
export function isStandardCesiumWmtsTms(tms: WmtsTileMatrixSet): boolean {
  if (tms.tileMatrices.length === 0) return false;
  const sorted = [...tms.tileMatrices].sort((a, b) => b.resolution - a.resolution);
  const tileW = sorted[0].tileWidth;
  const tileH = sorted[0].tileHeight;
  if (!(tileW > 0 && tileH > 0)) return false;

  if (tms.epsgCode === "EPSG:3857") {
    const level0Res = (WEB_MERCATOR_HALF_EXTENT * 2) / tileW;
    for (let level = 0; level < sorted.length; level++) {
      const m = sorted[level];
      if (m.tileWidth !== tileW || m.tileHeight !== tileH) return false;
      const expectedDim = 2 ** level;
      if (m.matrixWidth !== expectedDim || m.matrixHeight !== expectedDim) return false;
      const expectedRes = level0Res / expectedDim;
      if (Math.abs(m.resolution - expectedRes) / expectedRes > 0.02) return false;
      if (
        Math.abs(m.topLeftCorner[0] + WEB_MERCATOR_HALF_EXTENT) > 50 ||
        Math.abs(m.topLeftCorner[1] - WEB_MERCATOR_HALF_EXTENT) > 50
      ) {
        return false;
      }
    }
    return true;
  }

  if (tms.epsgCode === "EPSG:4326") {
    const level0Res = 180 / tileH;
    for (let level = 0; level < sorted.length; level++) {
      const m = sorted[level];
      if (m.tileWidth !== tileW || m.tileHeight !== tileH) return false;
      const expectedCols = 2 * 2 ** level;
      const expectedRows = 2 ** level;
      if (m.matrixWidth !== expectedCols || m.matrixHeight !== expectedRows) return false;
      const expectedRes = level0Res / 2 ** level;
      if (Math.abs(m.resolution - expectedRes) / expectedRes > 0.02) return false;
      if (Math.abs(m.topLeftCorner[0] + 180) > 0.01 || Math.abs(m.topLeftCorner[1] - 90) > 0.01) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function resolveEndpointUrl(href: string, baseUrl?: string): URL {
  if (baseUrl) {
    try {
      return new URL(href, baseUrl);
    } catch {
      // Fall through to standalone URL parsing.
    }
  }
  return new URL(href);
}

function looksLikeStaticCapabilitiesDoc(url: URL): boolean {
  const pathLower = url.pathname.toLowerCase();
  return pathLower.endsWith(".xml") || pathLower.includes("wmtscapabilities");
}

function sanitizeKvpBaseUrl(url: URL): string {
  const clean = new URL(url.toString());
  for (const key of [...clean.searchParams.keys()]) {
    if (WMTS_KVP_OPERATION_PARAMS.has(key.toLowerCase())) {
      clean.searchParams.delete(key);
    }
  }
  return clean.toString();
}

function replacePlaceholderIgnoreCase(template: string, key: string, value: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return template.replace(new RegExp(`\\{${escaped}\\}`, "gi"), () => value);
}

/**
 * Build a complete {@link WmtsLayerConfig} from parsed capabilities and the
 * user's chosen layer, style, format, dimensions, and TileMatrixSet.
 */
export function buildWmtsLayerConfig(
  capabilities: WmtsCapabilities,
  selection: WmtsLayerSelection,
): WmtsLayerConfig {
  const layer = capabilities.layers.find((entry) => entry.identifier === selection.layerId);
  if (!layer) {
    throw new Error(`WMTS layer "${selection.layerId}" was not found in GetCapabilities.`);
  }
  const link = layer.tileMatrixSetLinks.find(
    (entry) => entry.tileMatrixSet === selection.tileMatrixSetId,
  );
  const tms = capabilities.tileMatrixSets[selection.tileMatrixSetId];
  if (!tms) {
    throw new Error(
      `WMTS TileMatrixSet "${selection.tileMatrixSetId}" was not found in GetCapabilities.`,
    );
  }

  const defaultStyle =
    layer.styles.find((s) => s.isDefault)?.identifier ?? layer.styles[0]?.identifier ?? "default";
  const style = selection.styleId ?? defaultStyle;

  const preferredFormat =
    selection.format ??
    layer.formats.find((f) => /image\/png/i.test(f)) ??
    layer.formats.find((f) => /image\/jpe?g/i.test(f)) ??
    layer.formats[0] ??
    layer.resourceUrls[0]?.format ??
    "image/png";

  const dimensions: Record<string, string> = {};
  for (const dim of layer.dimensions) {
    const chosen = selection.dimensions?.[dim.identifier] ?? dim.defaultValue ?? dim.values[0];
    if (chosen !== undefined && chosen !== "") {
      dimensions[dim.identifier] = chosen;
    }
  }

  const exactRest = !selection.preferKvp
    ? layer.resourceUrls.find((r) => r.format.toLowerCase() === preferredFormat.toLowerCase())
    : undefined;
  // Only fall back to the first REST template when the user did not explicitly request
  // a different format (or when no KVP endpoint exists and the layer only lists that format).
  const matchingRest =
    exactRest ?? (!selection.preferKvp && !selection.format ? layer.resourceUrls[0] : undefined);

  let requestEncoding: "RESTful" | "KVP";
  let tileUrlTemplate: string;
  let kvpBaseUrl: string | undefined;

  if (matchingRest) {
    requestEncoding = "RESTful";
    let tpl = matchingRest.template;
    if (selection.capabilitiesUrl && !/^https?:\/\//i.test(tpl)) {
      try {
        tpl = new URL(tpl, selection.capabilitiesUrl)
          .toString()
          .replace(/%7B/gi, "{")
          .replace(/%7D/gi, "}");
      } catch {
        // Keep template as advertised if resolution fails.
      }
    }
    tpl = replacePlaceholderIgnoreCase(tpl, "Style", encodeURIComponent(style));
    tpl = replacePlaceholderIgnoreCase(tpl, "TileMatrixSet", encodeURIComponent(tms.identifier));
    tpl = replacePlaceholderIgnoreCase(tpl, "Format", encodeURIComponent(preferredFormat));
    for (const [dimKey, dimVal] of Object.entries(dimensions)) {
      tpl = replacePlaceholderIgnoreCase(tpl, dimKey, encodeURIComponent(dimVal));
    }
    tileUrlTemplate = tpl;
  } else {
    requestEncoding = "KVP";
    let rawBase = capabilities.kvpGetTileUrl;
    if (!rawBase && selection.capabilitiesUrl) {
      try {
        const capUrl = new URL(selection.capabilitiesUrl);
        if (!looksLikeStaticCapabilitiesDoc(capUrl)) {
          rawBase = selection.capabilitiesUrl;
        }
      } catch {
        // Invalid URL handled below.
      }
    }
    if (!rawBase) {
      throw new Error(
        selection.format && layer.resourceUrls.length > 0
          ? `WMTS layer "${layer.identifier}" does not advertise a tile endpoint supporting "${preferredFormat}".`
          : "WMTS service does not advertise a RESTful template or KVP GetTile URL.",
      );
    }
    const parsed = resolveEndpointUrl(rawBase, selection.capabilitiesUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      if (WMTS_KVP_OPERATION_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    kvpBaseUrl = sanitizeKvpBaseUrl(parsed);
    parsed.searchParams.set("SERVICE", "WMTS");
    parsed.searchParams.set("REQUEST", "GetTile");
    parsed.searchParams.set("VERSION", capabilities.version || "1.0.0");
    parsed.searchParams.set("LAYER", layer.identifier);
    parsed.searchParams.set("STYLE", style);
    parsed.searchParams.set("FORMAT", preferredFormat);
    parsed.searchParams.set("TILEMATRIXSET", tms.identifier);
    for (const [dimKey, dimVal] of Object.entries(dimensions)) {
      parsed.searchParams.set(dimKey, dimVal);
    }
    // Keep placeholders literal (unencoded) so tile formatting is uniform across RESTful and KVP.
    const sep = parsed.search ? "&" : "?";
    tileUrlTemplate = `${parsed.toString()}${sep}TILEMATRIX={TileMatrix}&TILEROW={TileRow}&TILECOL={TileCol}`;
  }

  const firstMatrix = tms.tileMatrices[0];
  return {
    capabilitiesUrl: selection.capabilitiesUrl,
    layer: layer.identifier,
    style,
    format: preferredFormat,
    tileMatrixSetId: tms.identifier,
    crs: tms.supportedCrs,
    epsgCode: tms.epsgCode,
    requestEncoding,
    tileUrlTemplate,
    ...(kvpBaseUrl ? { kvpBaseUrl } : {}),
    ...(Object.keys(dimensions).length > 0 ? { dimensions } : {}),
    tileWidth: firstMatrix?.tileWidth ?? 256,
    tileHeight: firstMatrix?.tileHeight ?? 256,
    tileMatrices: tms.tileMatrices,
    ...(link?.limits ? { limits: link.limits } : {}),
    ...(layer.wgs84Bbox ? { wgs84Bbox: layer.wgs84Bbox } : {}),
  };
}

/**
 * Substitute concrete `{TileMatrix}`, `{TileRow}`, `{TileCol}` values into a
 * {@link WmtsLayerConfig}'s template.
 */
export function formatWmtsTileUrl(
  config: Pick<WmtsLayerConfig, "tileUrlTemplate">,
  matrixId: string,
  tileRow: number,
  tileCol: number,
): string {
  let url = config.tileUrlTemplate;
  url = replacePlaceholderIgnoreCase(url, "TileMatrix", encodeURIComponent(matrixId));
  url = replacePlaceholderIgnoreCase(url, "TileRow", String(tileRow));
  url = replacePlaceholderIgnoreCase(url, "TileCol", String(tileCol));
  return url;
}

/**
 * Convert a standard Web Mercator {@link WmtsLayerConfig} into a direct
 * MapLibre `{z}/{x}/{y}` template when its TileMatrixSet is a standard Web
 * Mercator quadtree without custom limits; otherwise returns `null` so callers
 * route through the TileMatrixSet compositor.
 */
export function standardWebMercatorTileUrl(config: WmtsLayerConfig): string | null {
  if (config.limits && config.limits.length > 0) return null;
  const tms: WmtsTileMatrixSet = {
    identifier: config.tileMatrixSetId,
    supportedCrs: config.crs,
    epsgCode: config.epsgCode,
    tileMatrices: config.tileMatrices,
  };
  if (!isStandardWebMercatorTms(tms)) return null;
  let url = config.tileUrlTemplate;
  url = replacePlaceholderIgnoreCase(url, "TileMatrix", "{z}");
  url = replacePlaceholderIgnoreCase(url, "TileRow", "{y}");
  url = replacePlaceholderIgnoreCase(url, "TileCol", "{x}");
  return url;
}

/**
 * Compute the CRS bounding box `[minX, minY, maxX, maxY]` and ground resolution
 * (CRS units/pixel) of a square quadtree tile `(z, x, y)` in `tileMatrixSet`.
 */
export function mapTileCrsBounds(
  tileMatrixSet: MapCrsTileMatrixSet,
  z: number,
  x: number,
  y: number,
  tileSize = 256,
): { bbox: [number, number, number, number]; resolution: number } {
  const tileSpan = tileMatrixSet.extentAtZoom0 / 2 ** z;
  const minX = tileMatrixSet.origin[0] + x * tileSpan;
  const maxX = minX + tileSpan;
  const maxY = tileMatrixSet.origin[1] - y * tileSpan;
  const minY = maxY - tileSpan;
  return {
    bbox: [minX, minY, maxX, maxY],
    resolution: tileSpan / tileSize,
  };
}

/**
 * Pick the WMTS TileMatrix whose resolution best matches `targetResolution`,
 * preferring the finest matrix at or slightly finer than the target resolution.
 */
export function selectWmtsMatrixForResolution(
  matrices: readonly WmtsTileMatrix[],
  targetResolution: number,
): WmtsTileMatrix | null {
  if (matrices.length === 0 || !Number.isFinite(targetResolution) || targetResolution <= 0) {
    return null;
  }
  const sorted = [...matrices].sort((a, b) => b.resolution - a.resolution);
  let best = sorted[0];
  let bestRatio = Math.abs(Math.log2(best.resolution / targetResolution));
  for (let i = 1; i < sorted.length; i++) {
    const candidate = sorted[i];
    const ratio = Math.abs(Math.log2(candidate.resolution / targetResolution));
    // Slight preference for sharper (smaller resolution) tiles when equidistant.
    if (
      ratio < bestRatio - 1e-6 ||
      (Math.abs(ratio - bestRatio) <= 1e-6 && candidate.resolution < best.resolution)
    ) {
      best = candidate;
      bestRatio = ratio;
    }
  }
  return best;
}

function tilesForMatrix(
  config: WmtsLayerConfig,
  matrix: WmtsTileMatrix,
  bbox: [number, number, number, number],
  maxSourceTiles: number,
): WmtsTilePlan | "too-many" | null {
  const spanX = matrix.tileWidth * matrix.resolution;
  const spanY = matrix.tileHeight * matrix.resolution;
  if (!(spanX > 0) || !(spanY > 0)) return null;

  const [originX, originY] = matrix.topLeftCorner;
  const epsX = spanX * 1e-9;
  const epsY = spanY * 1e-9;

  let minCol = Math.floor((bbox[0] - originX + epsX) / spanX);
  let maxCol = Math.floor((bbox[2] - originX - epsX) / spanX);
  let minRow = Math.floor((originY - bbox[3] + epsY) / spanY);
  let maxRow = Math.floor((originY - bbox[1] - epsY) / spanY);

  let boundMinCol = 0;
  let boundMaxCol = matrix.matrixWidth - 1;
  let boundMinRow = 0;
  let boundMaxRow = matrix.matrixHeight - 1;

  const limit = config.limits?.find((entry) => entry.tileMatrix === matrix.identifier);
  if (limit) {
    boundMinCol = Math.max(boundMinCol, limit.minTileCol);
    boundMaxCol = Math.min(boundMaxCol, limit.maxTileCol);
    boundMinRow = Math.max(boundMinRow, limit.minTileRow);
    boundMaxRow = Math.min(boundMaxRow, limit.maxTileRow);
  }

  minCol = Math.max(minCol, boundMinCol);
  maxCol = Math.min(maxCol, boundMaxCol);
  minRow = Math.max(minRow, boundMinRow);
  maxRow = Math.min(maxRow, boundMaxRow);

  if (minCol > maxCol || minRow > maxRow) return null;

  const count = (maxCol - minCol + 1) * (maxRow - minRow + 1);
  if (count > maxSourceTiles) return "too-many";

  const tiles: WmtsPlannedTile[] = [];
  for (let row = minRow; row <= maxRow; row++) {
    const tileMaxY = originY - row * spanY;
    const tileMinY = tileMaxY - spanY;
    for (let col = minCol; col <= maxCol; col++) {
      const tileMinX = originX + col * spanX;
      const tileMaxX = tileMinX + spanX;
      tiles.push({
        row,
        col,
        url: formatWmtsTileUrl(config, matrix.identifier, row, col),
        bbox: [tileMinX, tileMinY, tileMaxX, tileMaxY],
      });
    }
  }
  return { matrix, tiles };
}

/**
 * Plan the exact WMTS tiles covering a target CRS bounding box `bbox` at
 * `targetResolution`, respecting advertised origins, tile sizes, matrix
 * dimensions, and `TileMatrixLimits`.
 *
 * Returns `null` when `bbox` falls outside the advertised matrix bounds (so
 * callers return an empty transparent tile instead of sending out-of-range
 * HTTP 400 requests).
 */
export function wmtsTilesCoveringBbox(
  config: WmtsLayerConfig,
  bbox: [number, number, number, number],
  targetResolution: number,
  maxSourceTiles = 16,
): WmtsTilePlan | null {
  if (config.tileMatrices.length === 0) return null;
  const sortedCoarseToFine = [...config.tileMatrices].sort((a, b) => b.resolution - a.resolution);
  const ideal = selectWmtsMatrixForResolution(sortedCoarseToFine, targetResolution);
  if (!ideal) return null;

  const startIndex = sortedCoarseToFine.indexOf(ideal);
  // If the ideal matrix would require more than maxSourceTiles (e.g. zoomed far
  // out on a local CRS grid), walk coarser until the request budget fits.
  for (let i = startIndex; i >= 0; i--) {
    const plan = tilesForMatrix(config, sortedCoarseToFine[i], bbox, maxSourceTiles);
    if (plan === "too-many") continue;
    return plan;
  }
  return null;
}

/**
 * Evaluate whether a WMTS TileMatrixSet can be rendered by the active engine
 * and current map CRS configuration.
 */
export function evaluateWmtsEngineCompatibility(
  tms: WmtsTileMatrixSet,
  context: WmtsEngineContext & { hasLimits?: boolean },
): WmtsCompatibilityResult {
  const epsg = tms.epsgCode;
  if (!epsg) {
    return { status: "unsupported", epsgCode: null, reason: "unknown-crs" };
  }

  if (context.engine === "maplibre") {
    const activeCode = context.mapCrs ? context.mapCrs.toUpperCase() : "EPSG:3857";
    if (epsg === activeCode) {
      return { status: "supported", epsgCode: epsg, reason: "compatible" };
    }
    return {
      status: "needs-map-crs",
      epsgCode: epsg,
      requiredCrs: epsg,
      reason: "switch-maplibre-crs",
    };
  }

  if (context.engine === "arcgis") {
    if (!isUniformOriginWmtsTms(tms)) {
      return {
        status: "unsupported",
        epsgCode: epsg,
        reason: "mapbox-custom-tms-unsupported",
      };
    }
    const activeCode = context.arcgisWkid ? `EPSG:${context.arcgisWkid}` : "EPSG:3857";
    if (epsg === activeCode) {
      return { status: "supported", epsgCode: epsg, reason: "compatible" };
    }
    return {
      status: "needs-map-crs",
      epsgCode: epsg,
      requiredCrs: epsg,
      reason: "switch-arcgis-crs",
    };
  }

  if (context.engine === "cesium") {
    if (isStandardCesiumWmtsTms(tms)) {
      return { status: "supported", epsgCode: epsg, reason: "compatible" };
    }
    return {
      status: "unsupported",
      epsgCode: epsg,
      reason: "cesium-projected-unsupported",
    };
  }

  // Mapbox only supports standard Web Mercator tile grids without custom TileMatrixLimits.
  if (isStandardWebMercatorTms(tms) && !context.hasLimits) {
    return { status: "supported", epsgCode: epsg, reason: "compatible" };
  }
  return {
    status: "unsupported",
    epsgCode: epsg,
    reason: "mapbox-custom-tms-unsupported",
  };
}

function isValidTileMatrix(value: unknown): value is WmtsTileMatrix {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.identifier === "string" &&
    m.identifier.length > 0 &&
    typeof m.scaleDenominator === "number" &&
    Number.isFinite(m.scaleDenominator) &&
    m.scaleDenominator > 0 &&
    typeof m.resolution === "number" &&
    Number.isFinite(m.resolution) &&
    m.resolution > 0 &&
    Array.isArray(m.topLeftCorner) &&
    m.topLeftCorner.length === 2 &&
    typeof m.topLeftCorner[0] === "number" &&
    Number.isFinite(m.topLeftCorner[0]) &&
    typeof m.topLeftCorner[1] === "number" &&
    Number.isFinite(m.topLeftCorner[1]) &&
    typeof m.tileWidth === "number" &&
    Number.isFinite(m.tileWidth) &&
    m.tileWidth > 0 &&
    typeof m.tileHeight === "number" &&
    Number.isFinite(m.tileHeight) &&
    m.tileHeight > 0 &&
    typeof m.matrixWidth === "number" &&
    Number.isFinite(m.matrixWidth) &&
    m.matrixWidth > 0 &&
    typeof m.matrixHeight === "number" &&
    Number.isFinite(m.matrixHeight) &&
    m.matrixHeight > 0
  );
}

/** Runtime type guard for persisted `layer.source.wmts` configurations. */
export function isWmtsLayerConfig(value: unknown): value is WmtsLayerConfig {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.layer !== "string" ||
    typeof candidate.tileMatrixSetId !== "string" ||
    typeof candidate.tileUrlTemplate !== "string" ||
    (candidate.epsgCode !== null && typeof candidate.epsgCode !== "string") ||
    typeof candidate.tileWidth !== "number" ||
    !Number.isFinite(candidate.tileWidth) ||
    candidate.tileWidth <= 0 ||
    typeof candidate.tileHeight !== "number" ||
    !Number.isFinite(candidate.tileHeight) ||
    candidate.tileHeight <= 0 ||
    !Array.isArray(candidate.tileMatrices) ||
    candidate.tileMatrices.length === 0
  ) {
    return false;
  }
  return candidate.tileMatrices.every(isValidTileMatrix);
}
