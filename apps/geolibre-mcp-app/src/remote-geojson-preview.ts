import { geojsonHasZCoordinates, type GeoLibreLayer } from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { NetworkConsent } from "./network-consent";
import { previewI18n } from "./preview-i18n";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.remoteGeoJson");

/** Upper bound on features accepted from a single remote GeoJSON response. */
export const MAX_REMOTE_GEOJSON_FEATURES = 100_000;

const GEOJSON_GEOMETRY_TYPES = new Set([
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "GeometryCollection",
]);

/** Query-parameter names that indicate credentials or signed tokens (mirrors Python server). */
const CREDENTIAL_QUERY_NAMES = new Set([
  "requestheaders",
  "headers",
  "authorization",
  "apikey",
  "apikeys",
  "accesstoken",
  "token",
  "password",
  "clientsecret",
  "connectionstring",
  "secret",
  "bearer",
  "auth",
  "authkey",
  "sastoken",
  "subscriptionkey",
  "signature",
  "pwd",
  "key",
  "tk",
  "sig",
  "se",
  "sp",
  "sv",
  "sr",
  "st",
  "skoid",
  "sktid",
  "skt",
  "ske",
  "sks",
  "skv",
  "si",
  "scid",
  "awsaccesskeyid",
  "googleaccessid",
  "accesskey",
  "secretkey",
  "privatekey",
  "credential",
  "credentials",
  "clientid",
  "consumerkey",
  "consumersecret",
  "oauthsecret",
]);

/** Whether a parsed URL carries credential-like query parameters. */
export function hasCredentialQueryParams(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    const normalized = key.toLowerCase().replace(/[-_]/g, "");
    if (
      normalized.startsWith("xamz") ||
      normalized.startsWith("xgoog") ||
      CREDENTIAL_QUERY_NAMES.has(normalized)
    ) {
      return true;
    }
  }
  return false;
}

/** Parse an HTTP(S) URL string, returning null for malformed or control-char inputs. */
export function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

/** Whether a parsed HTTP(S) URL is public and free of embedded credentials or token params. */
export function isPublicNonCredentialedUrl(url: URL): boolean {
  return !url.username && !url.password && !hasCredentialQueryParams(url);
}

/** Return a canonical public HTTP(S) URL string, or null if invalid or credential-bearing. */
export function publicHttpUrl(value: unknown): string | null {
  const url = parseHttpUrl(value);
  if (!url || !isPublicNonCredentialedUrl(url)) return null;
  return url.href;
}

function candidateRemoteGeoJsonUrls(layer: GeoLibreLayer): string[] {
  if (layer.type !== "geojson" || layer.geojson) return [];
  if (
    layer.metadata?.externalNativeLayer === true ||
    layer.metadata?.sourceKind === "maplibre-gl-vector"
  ) {
    return [];
  }
  const source = layer.source as Record<string, unknown> | undefined;
  if (typeof source?.arcgisQueryUrl === "string" && source.arcgisQueryUrl.trim().length > 0) {
    return [];
  }
  const urls: string[] = [];
  if (typeof source?.data === "string" && source.data.trim().length > 0) urls.push(source.data);
  if (typeof source?.url === "string" && source.url.trim().length > 0) urls.push(source.url);
  return urls;
}

/**
 * The public HTTP(S) URL for a remote GeoJSON layer without inline data, or
 * null if the layer has inline data, is plugin-owned, or has no public URL.
 */
export function remoteGeoJsonUrl(layer: GeoLibreLayer): string | null {
  const candidates = candidateRemoteGeoJsonUrls(layer);
  for (const raw of candidates) {
    const parsed = parseHttpUrl(raw);
    if (parsed && !isPublicNonCredentialedUrl(parsed)) return null;
  }
  for (const raw of candidates) {
    const url = publicHttpUrl(raw);
    if (url) return url;
  }
  return null;
}

/** Whether a remote GeoJSON layer carries an HTTP(S) URL with credentials or token params. */
export function hasCredentialedRemoteGeoJsonUrl(layer: GeoLibreLayer): boolean {
  return candidateRemoteGeoJsonUrls(layer).some((raw) => {
    const url = parseHttpUrl(raw);
    return url !== null && !isPublicNonCredentialedUrl(url);
  });
}

/** Whether this layer should be loaded asynchronously as a remote GeoJSON URL. */
export function isPreviewRemoteGeoJsonLayer(layer: GeoLibreLayer): boolean {
  return remoteGeoJsonUrl(layer) !== null;
}

const GEOMETRY_DEPTH: Record<string, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

function isPosition(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.every((coord) => typeof coord === "number" && Number.isFinite(coord))
  );
}

function isNestedPositions(value: unknown, depth: number): boolean {
  if (depth === 0) return isPosition(value);
  return Array.isArray(value) && value.every((item) => isNestedPositions(item, depth - 1));
}

function isValidGeometry(value: unknown, collectionDepth = 0): value is Geometry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.type !== "string" || !GEOJSON_GEOMETRY_TYPES.has(candidate.type)) {
    return false;
  }
  if (candidate.type === "GeometryCollection") {
    if (collectionDepth >= 8) return false;
    return (
      Array.isArray(candidate.geometries) &&
      candidate.geometries.every((geom) => isValidGeometry(geom, collectionDepth + 1))
    );
  }
  const depth = GEOMETRY_DEPTH[candidate.type];
  return depth !== undefined && isNestedPositions(candidate.coordinates, depth);
}

function isValidFeature(value: unknown): value is Feature {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== "Feature") return false;
  if (candidate.geometry !== null && !isValidGeometry(candidate.geometry)) return false;
  if (
    candidate.properties !== null &&
    candidate.properties !== undefined &&
    (typeof candidate.properties !== "object" || Array.isArray(candidate.properties))
  ) {
    return false;
  }
  return true;
}

/**
 * Validate and normalize an untrusted JSON payload into a GeoJSON
 * FeatureCollection. Accepts a FeatureCollection, a single Feature, or a
 * standalone Geometry object.
 */
export function normalizeGeoJsonPayload(raw: unknown): FeatureCollection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(t("invalidJson"));
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.type === "FeatureCollection") {
    if (!Array.isArray(candidate.features)) throw new Error(t("invalidJson"));
    if (candidate.features.length > MAX_REMOTE_GEOJSON_FEATURES) {
      throw new Error(t("tooManyFeatures", { limit: MAX_REMOTE_GEOJSON_FEATURES }));
    }
    const features: Feature[] = [];
    for (const item of candidate.features) {
      if (!isValidFeature(item)) throw new Error(t("invalidJson"));
      features.push({
        type: "Feature",
        ...(item.id !== undefined ? { id: item.id } : {}),
        geometry: item.geometry,
        properties: item.properties ?? {},
      });
    }
    return { type: "FeatureCollection", features };
  }
  if (isValidFeature(candidate)) {
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          ...(candidate.id !== undefined ? { id: candidate.id } : {}),
          geometry: candidate.geometry,
          properties: candidate.properties ?? {},
        },
      ],
    };
  }
  if (isValidGeometry(candidate)) {
    return {
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: candidate, properties: {} }],
    };
  }
  throw new Error(t("invalidJson"));
}

/**
 * Fetch and validate a remote GeoJSON URL layer through preview network
 * consent, returning a resolved layer ready for `@geolibre/map/headless` sync.
 */
export async function loadRemoteGeoJsonLayer(
  layer: GeoLibreLayer,
  fetchJson: NetworkConsent["fetchJson"],
  signal: AbortSignal,
): Promise<GeoLibreLayer> {
  signal.throwIfAborted();
  const url = remoteGeoJsonUrl(layer);
  if (!url) throw new Error(t("noPublicUrl"));
  const payload = await fetchJson(url, signal);
  signal.throwIfAborted();
  const geojson = normalizeGeoJsonPayload(payload);
  if (layer.style.elevation3dEnabled === true && geojsonHasZCoordinates(geojson)) {
    throw new Error(t("elevationUnsupported"));
  }
  return {
    ...layer,
    geojson,
  };
}
