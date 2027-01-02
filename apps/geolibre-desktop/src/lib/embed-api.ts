// The wire protocol for the embed API: the versioned `postMessage` conversation
// a host page (a portal, an ERP, a dashboard) has with a framed GeoLibre at
// runtime, instead of encoding everything in the initial URL (issue #1462).
//
// This module has no store or map dependency, and its readers take their inputs
// as parameters, so the envelope, the origin allowlist, and every verb payload
// are unit-testable. The defaults of `readEmbedOrigins` do consult `window`, the
// build env and the active deployment policy (`getDeploymentPolicy`), which
// tests bypass by passing explicit arguments. The runtime wiring lives in
// `hooks/useEmbedApi.ts`.
//
// Relationship to the other bridges: `useEmbedBridge`/`useCommandBridge` speak an
// unversioned, fully-trusted protocol with the GeoLibre Jupyter widget, which
// owns the page it embeds. The embed API is the opposite situation — a host that
// GeoLibre does not control — so it is off unless the deployment names the
// origins it trusts, and every message is checked against that list.

import type { Feature, Geometry } from "geojson";
import {
  LAYER_TYPES,
  getBuildEnvironment,
  hasRestorableLayerSource,
  compareDateEndpoints,
  normalizeAppParameters,
  validateMapExpression,
} from "@geolibre/core";
import type { AppParameter, AppParameterValue, GeoLibreLayer } from "@geolibre/core";
import { getDeploymentPolicy } from "./deployment-env";
import { EMBED_API_SOURCE, EMBED_API_VERSION, type AddLayerSpec } from "@geolibre/embed";
import { isFileHandlerDataType } from "@geolibre/plugins/file-handler-registry";

export { EMBED_API_SOURCE, EMBED_API_VERSION };
/** Versions understood by the app. V1 remains accepted for existing hosts. */
export const SUPPORTED_EMBED_API_VERSIONS = [1, EMBED_API_VERSION] as const;

/**
 * Deployment variable naming the origins allowed to drive a framed app.
 * Comma- or whitespace-separated, e.g. `https://erp.example.com,https://portal.example.com`.
 * A single `*` allows any origin and is only appropriate on a private network.
 */
export const EMBED_ORIGINS_ENV = "VITE_GEOLIBRE_EMBED_ORIGINS";

/** Any-origin wildcard accepted in the allowlist. */
export const EMBED_ORIGIN_WILDCARD = "*";

/** Quiet period before a layer's `featuresChanged` is emitted. */
export const EMBED_FEATURES_DEBOUNCE_MS = 250;

type EnvRecord = Record<string, string | undefined> | undefined;

/**
 * Normalize an allowlist value into a list of origins.
 *
 * Entries may be written as bare origins (`https://erp.example.com`) or as any
 * URL on that origin (`https://erp.example.com/app/`); both normalize to the
 * origin. Entries that are not parseable as an origin are dropped rather than
 * silently widening the list.
 *
 * @param raw - The configured value, typically a comma-separated string.
 * @returns Deduplicated origins, possibly containing {@link EMBED_ORIGIN_WILDCARD}.
 */
export function parseEmbedOrigins(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const origins: string[] = [];
  for (const entry of raw.split(/[\s,]+/)) {
    const value = entry.trim();
    if (!value) continue;
    if (value === EMBED_ORIGIN_WILDCARD) {
      if (!origins.includes(EMBED_ORIGIN_WILDCARD)) origins.push(EMBED_ORIGIN_WILDCARD);
      continue;
    }
    let origin: string;
    try {
      origin = new URL(value).origin;
    } catch {
      continue;
    }
    // `new URL("mailto:a@b").origin` is the string "null"; reject those rather
    // than storing a value that can never match a real host.
    if (!origin || origin === "null") continue;
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * Read the configured embed-API origin allowlist.
 *
 * Checks the Docker entrypoint's runtime config (`__GEOLIBRE_DEPLOYMENT_ENV__`,
 * so an operator can set it with `-e GEOLIBRE_EMBED_ORIGINS=...` without
 * rebuilding) before the build-time Vite env.
 *
 * @param viteEnv - Build-time env; defaults to the allowlisted build env.
 * @param deploymentEnv - Runtime env; defaults to the value the Docker image
 *   writes onto `window`.
 * @returns The allowed origins, empty when the API is not enabled.
 */
export function readEmbedOrigins(
  viteEnv?: EnvRecord,
  deploymentEnv?: EnvRecord,
  policyOrigins: readonly string[] | undefined = getDeploymentPolicy()?.sharing?.embedOrigins,
): string[] {
  // deployment.json wins outright; an empty list turns the embed API off.
  if (policyOrigins !== undefined) return parseEmbedOrigins(policyOrigins.join(","));
  const runtime =
    deploymentEnv ??
    (typeof window === "undefined"
      ? undefined
      : (window as unknown as { __GEOLIBRE_DEPLOYMENT_ENV__?: EnvRecord })
          .__GEOLIBRE_DEPLOYMENT_ENV__);
  const fromRuntime = parseEmbedOrigins(runtime?.[EMBED_ORIGINS_ENV]);
  if (fromRuntime.length > 0) return fromRuntime;
  const build = viteEnv ?? (getBuildEnvironment() as EnvRecord);
  return parseEmbedOrigins(build?.[EMBED_ORIGINS_ENV]);
}

/**
 * Whether `origin` may talk to the embed API.
 *
 * @param origin - `MessageEvent.origin` of an inbound message.
 * @param allowed - The configured allowlist.
 * @returns True when the origin is listed (or the list is the wildcard).
 */
export function isEmbedOriginAllowed(
  origin: string | null | undefined,
  allowed: string[],
): boolean {
  if (allowed.length === 0) return false;
  if (allowed.includes(EMBED_ORIGIN_WILDCARD)) return true;
  if (!origin) return false;
  return allowed.includes(origin);
}

/** Camera target for {@link EmbedCommand} `setView`. */
export type EmbedViewTarget =
  | { kind: "bbox"; bbox: [number, number, number, number] }
  | {
      kind: "camera";
      center?: [number, number];
      zoom?: number;
      bearing?: number;
      pitch?: number;
      duration?: number;
    };

/** Which features `highlightFeature` should mark. */
export interface EmbedHighlightTarget {
  layerId: string;
  featureIds: string[];
  /** Property equality pairs; a feature matches when every pair matches. */
  filter: Record<string, unknown> | null;
  /** Zoom the map to the highlighted features. */
  fit: boolean;
}

/** A validated host → app command. */
export type EmbedCommand =
  | { type: "loadProject"; url: string }
  | { type: "setView"; target: EmbedViewTarget }
  | { type: "highlightFeature"; target: EmbedHighlightTarget }
  | { type: "openTool"; id: string; params: Record<string, string> }
  | { type: "setLayerVisibility"; layerId: string; visible: boolean }
  | { type: "listLayers" }
  | { type: "setFilter"; layerId: string; expression: unknown[] | null }
  | { type: "getRenderer" }
  | { type: "setRenderer"; renderer: "maplibre" | "cesium" | "mapbox" | "arcgis" }
  | { type: "getViewport" }
  | { type: "addLayer"; spec: AddLayerSpec }
  | {
      type: "addData";
      url: string;
      styleUrl: string | null;
      dataType: string | null;
      fit: boolean;
    }
  | { type: "exportImage" }
  | { type: "getLayerFeatures"; layerId: string }
  | { type: "getDrawnFeatures" }
  | { type: "getAppParameters" }
  | { type: "setAppParameter"; id: string; value: unknown }
  | { type: "resetAppParameters" }
  | { type: "ping" };

/** A parsed inbound message: the command plus the host's correlation id. */
export interface EmbedRequest {
  command: EmbedCommand;
  /** Echoed back in the `ack` event when the host supplied one. */
  requestId: string | null;
}

/** App → host event names. */
export type EmbedEventType =
  | "ready"
  | "ack"
  | "projectLoaded"
  | "selectionChanged"
  | "rendererchange"
  | "viewChanged"
  | "toolCompleted"
  | "serverFileWritten"
  | "featuresChanged";

/** An app → host message, ready to hand to `postMessage`. */
export interface EmbedEvent {
  v: number;
  source: typeof EMBED_API_SOURCE;
  type: EmbedEventType;
  payload: Record<string, unknown>;
}

/**
 * The `postMessage` targets an outbound event goes to.
 *
 * Before the host has sent an allowed message there is no single origin to
 * address, so a broadcast goes to every configured origin — otherwise a host
 * would have to speak first just to hear `ready`. Once its origin is known,
 * everything is scoped to exactly that origin, keeping later payloads off any
 * other frame that happens to share the allowlist. The wildcard collapses to
 * `"*"` rather than enumerating, since that is what it means.
 *
 * @param hostOrigin - The host's origin, learned from its first allowed
 *   message; null until then.
 * @param allowedOrigins - The configured allowlist.
 */
export function embedEventTargets(hostOrigin: string | null, allowedOrigins: string[]): string[] {
  if (hostOrigin) return [hostOrigin];
  if (allowedOrigins.includes(EMBED_ORIGIN_WILDCARD)) return [EMBED_ORIGIN_WILDCARD];
  return allowedOrigins;
}

/**
 * The envelope versions one outbound event is sent as.
 *
 * An `ack` answers in the version its request used, so it passes `version`
 * explicitly. A broadcast has no request to follow: until a host has sent one,
 * it goes out as **both** v2 and v1, so a listen-only integration of either
 * vintage receives it — a v1 host that only subscribes to `selectionChanged`
 * and friends never sends a request, and would otherwise be pinned to nothing
 * and hear only v2. The first request pins every later broadcast.
 *
 * @param version - The version this event must use, if it answers a request.
 * @param hostVersion - The version the host's first request declared, or null.
 */
export function embedEventVersions(
  version: 1 | 2 | undefined,
  hostVersion: 1 | 2 | null,
): readonly (1 | 2)[] {
  if (version) return [version];
  if (hostVersion) return [hostVersion];
  return [2, 1];
}

/**
 * The envelope version an inbound message declared.
 *
 * Only v1 is distinguished: {@link parseEmbedRequest} has already rejected any
 * version outside {@link SUPPORTED_EMBED_API_VERSIONS}, so anything else is the
 * current version.
 *
 * @param data - `MessageEvent.data`.
 */
export function embedRequestVersion(data: unknown): 1 | 2 {
  return isRecord(data) && data.v === 1 ? 1 : EMBED_API_VERSION;
}

/**
 * Build an app → host message envelope.
 *
 * @param type - The event name.
 * @param payload - Event data; must be structured-clone-safe.
 */
export function buildEmbedEvent(
  type: EmbedEventType,
  payload: Record<string, unknown>,
  version: 1 | 2 = EMBED_API_VERSION,
): EmbedEvent {
  return { v: version, source: EMBED_API_SOURCE, type, payload };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function coordinatePair(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const lng = finiteNumber(value[0]);
  const lat = finiteNumber(value[1]);
  return lng === null || lat === null ? null : [lng, lat];
}

function boundingBox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers = value.map(finiteNumber);
  if (numbers.some((entry) => entry === null)) return null;
  return numbers as [number, number, number, number];
}

/**
 * Whether a URL is safe to fetch a project from: an absolute http(s) URL or a
 * path on the app's own origin. Blocks `javascript:`, `data:`, and friends, the
 * same rule the scripting API applies to basemap URLs.
 */
function isFetchableUrl(value: unknown): value is string {
  return typeof value === "string" && (/^https?:\/\//i.test(value) || value.startsWith("/"));
}

/** Normalize a feature id the host may send as a string or a number. */
function featureIdString(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function parseSetView(payload: Record<string, unknown>): EmbedViewTarget | null {
  const bbox = boundingBox(payload.bbox ?? payload.bounds);
  if (bbox) return { kind: "bbox", bbox };
  const center = coordinatePair(payload.center);
  const zoom = finiteNumber(payload.zoom);
  const bearing = finiteNumber(payload.bearing);
  const pitch = finiteNumber(payload.pitch);
  const duration = finiteNumber(payload.duration);
  // At least one camera property is required; an empty payload is a no-op the
  // host almost certainly did not mean, so it is reported as an error instead.
  if (!center && zoom === null && bearing === null && pitch === null) return null;
  return {
    kind: "camera",
    ...(center ? { center } : {}),
    ...(zoom === null ? {} : { zoom }),
    ...(bearing === null ? {} : { bearing }),
    ...(pitch === null ? {} : { pitch }),
    ...(duration === null ? {} : { duration }),
  };
}

function parseHighlight(payload: Record<string, unknown>): EmbedHighlightTarget | null {
  const layerId = typeof payload.layerId === "string" ? payload.layerId : "";
  if (!layerId) return null;
  const ids: string[] = [];
  const single = featureIdString(payload.featureId);
  if (single !== null) ids.push(single);
  if (Array.isArray(payload.featureIds)) {
    for (const entry of payload.featureIds) {
      const id = featureIdString(entry);
      if (id !== null && !ids.includes(id)) ids.push(id);
    }
  }
  const filter = isRecord(payload.filter) ? payload.filter : null;
  // Clearing the highlight is expressed as `{layerId}` with neither ids nor a
  // filter, so an empty target is valid here (unlike setView).
  return { layerId, featureIds: ids, filter, fit: payload.fit === true };
}

function parseToolParams(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const params: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    // Tool forms are string-valued (the same shape `?tool=` prefill produces),
    // so numbers and booleans are stringified and anything else is dropped.
    if (typeof entry === "string") params[key] = entry;
    else if (typeof entry === "number" && Number.isFinite(entry)) params[key] = String(entry);
    else if (typeof entry === "boolean") params[key] = String(entry);
  }
  return params;
}

/**
 * Compile a host-sent `setFilter` expression through the MapLibre style spec —
 * the same check the Expression Builder runs — and describe the problem, or
 * null when it is a usable filter.
 *
 * `setFilter` stores its expression as `layer.embedFilter`, which `layer-sync`
 * merges into every render layer's filter (`["all", <geometry>, …]`) alongside
 * the layer's own quick filters, so a host filter and a user's filter narrow
 * the layer together rather than clobbering each other. A
 * malformed one cannot be reported from there: the store write always succeeds,
 * so the host would get `ok: true` and the failure would surface later, on a
 * `setFilter` call the host is no longer waiting on — or not at all. Compiling
 * here keeps the ack honest ("ok" means the map now filters on this).
 *
 * @param expression - The array the host sent.
 * @returns The compile problem, or null when the expression is usable.
 */
function checkFilterExpression(
  expression: unknown[],
): { expression: unknown[] } | { error: string } {
  let source: string;
  try {
    source = JSON.stringify(expression);
  } catch {
    // Structured clone preserves cycles, so an array that cannot be serialized
    // can genuinely arrive here.
    return { error: "the expression is not serializable" };
  }
  const validation = validateMapExpression(source, { expectedType: "boolean" });
  if (!validation.ok) {
    return { error: validation.errors.join("; ") || "not a MapLibre filter expression" };
  }
  // Return what was compiled, not what arrived. `JSON.stringify` rewrites
  // `undefined`, `NaN`, and `Infinity` — all of which survive a structured
  // clone — as `null`, so the host's array and the array the style spec
  // approved can differ. Storing the original would mean `layer-sync` applies a
  // value the `ok` ack never actually covered.
  return { expression: validation.parsed ?? expression };
}

/**
 * The only layer types a renderer draws from inline features rather than from a
 * fetched source. Every other type is URL- or tile-backed and ignores an inline
 * blob however well-formed it is: `layer-sync`'s raster path bails when
 * `getRenderableRasterTiles` finds no `tiles`/`url`, `syncImageLayer` needs
 * `source.url` plus `coordinates`, `syncVideoLayer` needs `source.urls`, and
 * the control-painted types (`cog`, `zarr`, `3d-tiles`, `arcgis`, `lidar`, …)
 * are handed their own URL by the control that registered them.
 *
 * An allowlist rather than a blocklist on purpose: a new layer type is
 * URL-backed far more often than not, so the safe default for one nobody
 * remembered to classify is "needs a real source".
 *
 * - `geojson`: `layer-sync` renders it from `layer.geojson`.
 * - `deckgl-viz`: `createDeckVizStoreLayer` keeps its features in `geojson`
 *   with a source holding only `{type, data: rows}`.
 */
const INLINE_FEATURE_LAYER_TYPES = ["geojson", "deckgl-viz"];

/**
 * Validate overlay corners (video/image): four [lng, lat] pairs matching
 * `isCornerCoordinates` in `@geolibre/map`.
 */
function isCornerCoordinates(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    !value.every(
      (corner) =>
        Array.isArray(corner) &&
        corner.length === 2 &&
        Number.isFinite(corner[0]) &&
        Number.isFinite(corner[1]) &&
        corner[0] >= -360 &&
        corner[0] <= 360 &&
        corner[1] >= -90 &&
        corner[1] <= 90,
    )
  ) {
    return false;
  }
  const lngs = (value as [number, number][]).map((corner) => corner[0]);
  const centre = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  return centre >= -180 && centre <= 180 && Math.max(...lngs) - Math.min(...lngs) <= 360;
}

/**
 * Whether an `addLayer` spec carries anything the map could actually render: a
 * re-fetchable source (`url`, `data`, `tiles[]`, `metadata.originalUrl` — the
 * same predicate the Layer Library uses), a `video` layer with `source.urls`
 * and valid corner `source.coordinates`, or, for an
 * {@link INLINE_FEATURE_LAYER_TYPES} type, inline features on the spec or as a
 * `data` object on the source.
 *
 * Without this a spec whose `source` does not match its `type` (say `xyz` with
 * no `tiles`) would be acked as a success, pushed into the store, listed by
 * `listLayers`, and then quietly render nothing — `layer-sync` has no fallback
 * for a source it cannot read. Rejecting it here turns that into an error the
 * host sees on the call it made.
 */
function hasRenderableEmbedSource(spec: Record<string, unknown>): boolean {
  const source = isRecord(spec.source) ? spec.source : {};
  // `syncVideoLayer` renders only when both `source.urls` and valid corner
  // `source.coordinates` are present, so check video specs before the generic
  // `hasRestorableLayerSource` fallback.
  if (spec.type === "video") {
    return (
      Array.isArray(source.urls) &&
      source.urls.some((url) => typeof url === "string" && url.trim() !== "") &&
      isCornerCoordinates(source.coordinates)
    );
  }
  if (
    hasRestorableLayerSource({ source, metadata: isRecord(spec.metadata) ? spec.metadata : {} })
  ) {
    return true;
  }
  if (typeof spec.type !== "string" || !INLINE_FEATURE_LAYER_TYPES.includes(spec.type)) {
    return false;
  }
  // Inline GeoJSON is an object, on the spec's `geojson` or on `source.data`;
  // the `hasRestorableLayerSource` check above only counts a string there.
  return isRecord(spec.geojson) || isRecord(source.data);
}

/**
 * Schemes never valid on a host-supplied layer source. This cannot be
 * `loadProject`'s http(s) allowlist ({@link isFetchableUrl}): a layer source
 * legitimately carries a custom map protocol — `pmtiles://<remote url>`,
 * `mbtiles://` — so an allowlist would refuse layer types the API documents.
 * It blocks the script-capable and local schemes instead, the ones a URL field
 * has no business holding whoever the (allowlisted) host is.
 */
const BLOCKED_SOURCE_URL_SCHEME = /^\s*(?:javascript|vbscript|data|file|blob):/i;

/**
 * A URL as a browser would read its scheme. Tab, newline, and carriage return
 * are stripped from anywhere in a URL by the URL parser, so `java\tscript:` and
 * `javascript:` name the same scheme; comparing the raw string would miss the
 * first. Today's consumers are `fetch` and MapLibre source loading, neither of
 * which executes script, so this is depth rather than a live bypass — but the
 * check should not depend on which sink reads the field later.
 */
function normalizedUrl(value: string): string {
  // Strip ASCII tab/CR/LF anywhere and leading C0 controls/spaces, matching
  // WHATWG URL parsing before checking the scheme.
  return value.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, "");
}

/**
 * The first blocked URL on an `addLayer` spec, normalized, or null.
 *
 * The fields checked are exactly the ones {@link hasRenderableEmbedSource}
 * counts as making the layer renderable, so anything a renderer will actually
 * fetch has been through here.
 */
function blockedSpecUrl(spec: Record<string, unknown>): string | null {
  const source = isRecord(spec.source) ? spec.source : {};
  const metadata = isRecord(spec.metadata) ? spec.metadata : {};
  const candidates = [
    source.url,
    source.data,
    metadata.originalUrl,
    ...(Array.isArray(source.tiles) ? source.tiles : []),
    ...(Array.isArray(source.urls) ? source.urls : []),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = normalizedUrl(candidate);
    // The normalized form is returned, not the raw one, so the scheme the error
    // names is the scheme that was blocked.
    if (BLOCKED_SOURCE_URL_SCHEME.test(normalized)) return normalized;
  }
  return null;
}

/**
 * Validate an inbound `postMessage` payload as an embed-API request.
 *
 * A message must carry the protocol version and a known verb; anything else
 * (including the app's own outbound events, which carry `source`) is ignored so
 * the API can share a window with unrelated postMessage traffic.
 *
 * @param data - `MessageEvent.data`.
 * @returns The parsed request, `{command: null}` shaped as an error when the
 *   verb is known but its payload is invalid, or null when the message is not
 *   addressed to this API at all.
 */
export function parseEmbedRequest(
  data: unknown,
): EmbedRequest | { error: string; requestId: string | null } | null {
  if (!isRecord(data)) return null;
  if (!(SUPPORTED_EMBED_API_VERSIONS as readonly unknown[]).includes(data.v)) return null;
  if (typeof data.type !== "string") return null;
  // Our own events echo back when the host relays them; never treat one as a
  // command.
  if (data.source === EMBED_API_SOURCE) return null;
  const requestId = typeof data.requestId === "string" ? data.requestId : null;
  const payload = isRecord(data.payload) ? data.payload : {};
  const fail = (error: string) => ({ error, requestId });

  switch (data.type) {
    case "loadProject": {
      if (!isFetchableUrl(payload.url)) {
        return fail("loadProject: url must be an http(s) or root-relative URL");
      }
      return { command: { type: "loadProject", url: payload.url }, requestId };
    }
    case "getRenderer":
      return { command: { type: "getRenderer" }, requestId };
    case "setRenderer":
      /* eslint-disable local/no-renderer-kind-checks -- validates a renderer name */
      if (
        payload.renderer !== "maplibre" &&
        payload.renderer !== "cesium" &&
        payload.renderer !== "mapbox" &&
        payload.renderer !== "arcgis"
      )
        /* eslint-enable local/no-renderer-kind-checks */
        return fail("setRenderer: renderer must be maplibre, cesium, mapbox, or arcgis");
      return { command: { type: "setRenderer", renderer: payload.renderer }, requestId };
    case "setView": {
      const target = parseSetView(payload);
      if (!target) return fail("setView: expected a bbox or a center/zoom camera");
      return { command: { type: "setView", target }, requestId };
    }
    case "highlightFeature": {
      const target = parseHighlight(payload);
      if (!target) return fail("highlightFeature: layerId must be a non-empty string");
      return { command: { type: "highlightFeature", target }, requestId };
    }
    case "openTool": {
      const id = typeof payload.id === "string" ? payload.id : "";
      if (!id) return fail("openTool: id must be a non-empty string");
      return {
        command: { type: "openTool", id, params: parseToolParams(payload.params) },
        requestId,
      };
    }
    case "setLayerVisibility": {
      const layerId = typeof payload.layerId === "string" ? payload.layerId : "";
      if (!layerId || typeof payload.visible !== "boolean") {
        return fail("setLayerVisibility: expected layerId and boolean visible");
      }
      return {
        command: { type: "setLayerVisibility", layerId, visible: payload.visible },
        requestId,
      };
    }
    case "listLayers":
      return { command: { type: "listLayers" }, requestId };
    case "setFilter": {
      const layerId = typeof payload.layerId === "string" ? payload.layerId : "";
      const expression = payload.expression;
      if (!layerId || (expression !== null && !Array.isArray(expression))) {
        return fail("setFilter: expected layerId and a MapLibre expression array or null");
      }
      if (expression === null) {
        return { command: { type: "setFilter", layerId, expression: null }, requestId };
      }
      const checked = checkFilterExpression(expression);
      if ("error" in checked) return fail(`setFilter: ${checked.error}`);
      return {
        command: { type: "setFilter", layerId, expression: checked.expression },
        requestId,
      };
    }
    case "getViewport":
      return { command: { type: "getViewport" }, requestId };
    case "addLayer": {
      const spec = payload.spec;
      if (
        !isRecord(spec) ||
        typeof spec.id !== "string" ||
        !spec.id ||
        typeof spec.name !== "string" ||
        !spec.name ||
        typeof spec.type !== "string" ||
        !LAYER_TYPES.includes(spec.type as (typeof LAYER_TYPES)[number]) ||
        !isRecord(spec.source) ||
        (spec.visible !== undefined && typeof spec.visible !== "boolean") ||
        (spec.opacity !== undefined &&
          (typeof spec.opacity !== "number" ||
            !Number.isFinite(spec.opacity) ||
            spec.opacity < 0 ||
            spec.opacity > 1)) ||
        (spec.style !== undefined && !isRecord(spec.style)) ||
        (spec.metadata !== undefined && !isRecord(spec.metadata)) ||
        (spec.geojson !== undefined && !isRecord(spec.geojson)) ||
        (spec.beforeId !== undefined && typeof spec.beforeId !== "string")
      ) {
        return fail("addLayer: invalid project layer specification");
      }
      const blocked = blockedSpecUrl(spec);
      if (blocked) {
        return fail(`addLayer: unsupported URL scheme in "${blocked.trim().split(":")[0]}:"`);
      }
      if (!hasRenderableEmbedSource(spec)) {
        return fail(
          `addLayer: a "${spec.type}" layer needs a source with a url` +
            (INLINE_FEATURE_LAYER_TYPES.includes(spec.type)
              ? ", tiles, or inline features"
              : " or tiles"),
        );
      }
      return {
        command: { type: "addLayer", spec: spec as unknown as AddLayerSpec },
        requestId,
      };
    }
    case "addData": {
      if (!isFetchableUrl(payload.url) || !/^https?:/i.test(payload.url)) {
        return fail("addData: url must be an http(s) URL");
      }
      if (
        payload.styleUrl !== undefined &&
        (!isFetchableUrl(payload.styleUrl) || !/^https?:/i.test(payload.styleUrl))
      ) {
        return fail("addData: styleUrl must be an http(s) URL");
      }
      if (payload.fit !== undefined && typeof payload.fit !== "boolean") {
        return fail("addData: fit must be a boolean");
      }
      // A malformed hint is dropped with a warning, as the ?dataType= parameter does.
      // An empty one means no hint, silently, as an empty ?dataType= does.
      let dataType: string | null = null;
      if (payload.dataType !== undefined && payload.dataType !== null) {
        // Trimmed and lower-cased, like the ?dataType= parameter.
        const hint =
          typeof payload.dataType === "string" ? payload.dataType.trim().toLowerCase() : "";
        if (isFileHandlerDataType(hint)) {
          dataType = hint;
        } else if (hint !== "" || typeof payload.dataType !== "string") {
          console.warn(
            "[GeoLibre] addData: ignoring a malformed dataType; use lower-case letters, digits and hyphens.",
          );
        }
      }
      return {
        command: {
          type: "addData",
          url: payload.url,
          styleUrl: typeof payload.styleUrl === "string" ? payload.styleUrl : null,
          dataType,
          fit: payload.fit ?? true,
        },
        requestId,
      };
    }
    case "exportImage":
      return { command: { type: "exportImage" }, requestId };
    case "getLayerFeatures":
      if (typeof payload.layerId !== "string" || !payload.layerId) {
        return fail("getLayerFeatures: layerId must be a non-empty string");
      }
      return { command: { type: "getLayerFeatures", layerId: payload.layerId }, requestId };
    case "getDrawnFeatures":
      return { command: { type: "getDrawnFeatures" }, requestId };
    case "getAppParameters":
      return { command: { type: "getAppParameters" }, requestId };
    case "setAppParameter":
      if (typeof payload.id !== "string" || !payload.id) {
        return fail("setAppParameter: id must be a non-empty string");
      }
      if (payload.value === undefined) return fail("setAppParameter: value is required");
      return {
        command: { type: "setAppParameter", id: payload.id, value: payload.value },
        requestId,
      };
    case "resetAppParameters":
      return { command: { type: "resetAppParameters" }, requestId };
    case "ping":
      return { command: { type: "ping" }, requestId };
    default:
      return null;
  }
}

/**
 * Resolve the feature ids a highlight target names within a layer's features.
 *
 * Ids are resolved against the layer, not taken on trust: an explicit id is kept
 * only when a feature carries it under the same `String(feature.id ?? index)`
 * convention the map controller uses, and a `filter` selects every feature whose
 * properties equal all of the filter's pairs. An id that names nothing is
 * dropped here so the caller can tell a real match from a typo (or from a layer
 * whose features are not readable at all) rather than selecting a phantom.
 *
 * @param features - The layer's features, in map order. Only ids and properties
 *   are read, so a null-geometry feature (an attribute-only table) is accepted.
 * @param target - The parsed highlight target.
 * @returns Feature ids to highlight, in feature order for filter matches.
 */
export function resolveHighlightIds(
  features: Feature<Geometry | null>[],
  target: EmbedHighlightTarget,
): string[] {
  const known = new Set(features.map((feature, index) => String(feature.id ?? index)));
  const ids = target.featureIds.filter((id) => known.has(id));
  if (!target.filter) return ids;
  const pairs = Object.entries(target.filter);
  features.forEach((feature, index) => {
    const properties = (feature.properties ?? {}) as Record<string, unknown>;
    // Compare stringified values so a host that reads its ids from JSON (where
    // "42" and 42 are both plausible) still matches.
    const matches = pairs.every(([key, value]) => {
      const actual = properties[key];
      return (
        actual === value || (actual != null && value != null && String(actual) === String(value))
      );
    });
    if (!matches) return;
    const id = String(feature.id ?? index);
    if (!ids.includes(id)) ids.push(id);
  });
  return ids;
}

/**
 * Resolve the layer a command names, or throw the message the host receives in
 * its `ack`. Shared by `setLayerVisibility`, `setFilter`, and `highlightFeature`
 * so a stale layer id fails the same way for all three.
 *
 * @param layers - The store's layers.
 * @param layerId - The id the host sent.
 */
export function requireEmbedLayer(layers: GeoLibreLayer[], layerId: string): GeoLibreLayer {
  const layer = layers.find((item) => item.id === layerId);
  if (!layer) throw new Error(`No layer with id "${layerId}"`);
  return layer;
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

/** Why an app parameter cannot hold `value`, or null when it can. */
function appParameterValueProblem(parameter: AppParameter, value: unknown): string | null {
  switch (parameter.type) {
    case "number": {
      const number = finiteNumber(value);
      return number !== null && number >= parameter.min && number <= parameter.max
        ? null
        : `expected a number from ${parameter.min} to ${parameter.max}`;
    }
    case "select":
      return parameter.options.some((option) => option.value === value)
        ? null
        : `expected one of ${parameter.options.map((option) => `"${option.value}"`).join(", ")}`;
    case "boolean":
      return typeof value === "boolean" ? null : "expected true or false";
    case "date-range":
      // `minDate` and `maxDate` are hints for a date picker. The store does not
      // enforce them, but it does swap a reversed pair.
      return Array.isArray(value) &&
        value.length === 2 &&
        value.every(isIsoDate) &&
        compareDateEndpoints(value[0], value[1]) <= 0
        ? null
        : "expected a [start, end] pair of ISO 8601 dates, the earlier one first";
    case "aoi": {
      if (value === null) return null;
      // The store falls back to the default area for a geometry it cannot read,
      // so ask it with no default to fall back to.
      const [read] = normalizeAppParameters([{ ...parameter, value, defaultValue: null }]) ?? [];
      return read?.value ? null : "expected a Polygon or MultiPolygon geometry, or null";
    }
  }
}

/**
 * Check a `setAppParameter` value against the parameter it names, or throw the
 * message the host receives in its `ack`.
 *
 * The store repairs a bad value (it clamps a number, and keeps the default for
 * an unknown option), which suits a project file but would tell the host `ok`
 * for a value that was never applied.
 *
 * @param parameters - The store's app parameters.
 * @param id - The parameter id the host sent.
 * @param value - The value the host sent.
 * @returns The value, safe to hand to the store.
 */
export function requireAppParameterValue(
  parameters: readonly AppParameter[],
  id: string,
  value: unknown,
): AppParameterValue {
  const parameter = parameters.find((item) => item.id === id);
  if (!parameter) throw new Error(`No app parameter with id "${id}"`);
  const problem = appParameterValueProblem(parameter, value);
  if (problem) throw new Error(`Invalid value for app parameter "${id}": ${problem}`);
  return value as AppParameterValue;
}

/** One entry of the `listLayers` result. */
export interface EmbedLayerSummary {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  opacity: number;
}

/**
 * Project the store's layers down to the fields `listLayers` returns. Kept
 * narrow deliberately: the full layer record carries styles, features, and
 * local file paths that a host has no business reading.
 *
 * @param layers - The store's layers, in map order.
 */
export function embedLayerSummaries(layers: GeoLibreLayer[]): EmbedLayerSummary[] {
  return layers.map(({ id, name, type, visible, opacity }) => ({
    id,
    name,
    type,
    visible,
    opacity,
  }));
}

/**
 * Throw when a layer id is already in use.
 *
 * @param id - The id a new layer would take.
 * @param layers - The store's current layers.
 * @throws When a layer with that id exists.
 */
export function assertLayerIdAvailable(id: string, layers: readonly GeoLibreLayer[]): void {
  if (layers.some((layer) => layer.id === id)) {
    throw new Error(`A layer with id "${id}" already exists`);
  }
}

/**
 * Build the store layer an `addLayer` spec describes.
 *
 * The spec was already validated by {@link parseEmbedRequest}; the checks
 * repeated here are the ones that need the current store — a duplicate id — plus
 * the layer-type gate, which stays as a second line of defence because the cast
 * below is what puts the value in front of every renderer.
 *
 * @param spec - The validated spec from the host.
 * @param layers - The store's current layers, checked for an id collision.
 * @throws When the id is taken or the type is not a known layer type.
 */
export function buildEmbedLayer(spec: AddLayerSpec, layers: GeoLibreLayer[]): GeoLibreLayer {
  assertLayerIdAvailable(spec.id, layers);
  if (!(LAYER_TYPES as readonly string[]).includes(spec.type)) {
    throw new Error(`Unsupported layer type "${spec.type}"`);
  }
  return {
    id: spec.id,
    name: spec.name,
    type: spec.type as GeoLibreLayer["type"],
    source: spec.source,
    visible: spec.visible ?? true,
    opacity: spec.opacity ?? 1,
    style: (spec.style ?? {}) as unknown as GeoLibreLayer["style"],
    metadata: spec.metadata ?? {},
    ...(spec.geojson ? { geojson: spec.geojson as GeoLibreLayer["geojson"] } : {}),
    ...(spec.beforeId ? { beforeId: spec.beforeId } : {}),
  };
}

/**
 * Throw the message the host receives in its `ack` when the deployment has not
 * granted a capability. The same wording `exportImage` and the other gated
 * verbs use.
 *
 * @param capabilities - The store's `deploymentCapabilities`.
 * @param capability - The capability the command needs, e.g. `export:data`.
 */
export function assertEmbedCapability(
  capabilities: { has(capability: string): boolean },
  capability: string,
): void {
  if (!capabilities.has(capability)) throw new Error(`Missing ${capability} capability`);
}

/** What {@link createFeaturesChangeTracker} reports for one layer. */
export interface EmbedFeaturesChange {
  layerId: string;
  featureCount: number;
  /** True when the layer was removed; `featureCount` is then 0. */
  removed?: boolean;
}

/**
 * Detect geojson changes on layers and report them debounced per layer.
 *
 * Call `update` with the store's layers on every store change. A change is a
 * different `layer.geojson` reference, or a layer appearing with features: the
 * editor creates its Sketches layer together with the first drawing, so a first
 * appearance has to count. A burst of changes to one layer (a vertex drag)
 * collapses into one report after the quiet period, carrying the feature count
 * at that moment. Layers debounce independently. A removal is reported at once
 * with `removed: true` and drops any report still waiting. `reset` re-baselines
 * silently, which is how a whole-project load stays quiet.
 *
 * @param report - Receives each change.
 * @param getLayers - Reads the current layers when a timer fires.
 * @param debounceMs - Quiet period, defaults to {@link EMBED_FEATURES_DEBOUNCE_MS}.
 */
export function createFeaturesChangeTracker(
  report: (change: EmbedFeaturesChange) => void,
  getLayers: () => GeoLibreLayer[],
  debounceMs: number = EMBED_FEATURES_DEBOUNCE_MS,
) {
  const known = new Map<string, GeoLibreLayer["geojson"]>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Layers whose cleared state the host was told about; a later removal of
  // one of them is still worth a `removed: true` report.
  const cleared = new Set<string>();

  const clear = (layerId: string) => {
    const timer = timers.get(layerId);
    if (timer === undefined) return;
    clearTimeout(timer);
    timers.delete(layerId);
  };

  return {
    /** Diff against the previous layers; schedule a report per changed layer. */
    update(layers: GeoLibreLayer[]) {
      const present = new Set<string>();
      for (const layer of layers) {
        present.add(layer.id);
        const previous = known.get(layer.id);
        known.set(layer.id, layer.geojson);
        if (layer.geojson === previous) continue;
        clear(layer.id);
        if (!layer.geojson) {
          // The layer stays but lost its in-memory features: tell the host at
          // once (count 0, not removed) and drop any report still waiting.
          if (previous) {
            cleared.add(layer.id);
            report({ layerId: layer.id, featureCount: 0 });
          }
          continue;
        }
        cleared.delete(layer.id);
        timers.set(
          layer.id,
          setTimeout(() => {
            timers.delete(layer.id);
            const current = getLayers().find((item) => item.id === layer.id);
            if (!current?.geojson) return;
            report({ layerId: layer.id, featureCount: current.geojson.features.length });
          }, debounceMs),
        );
      }
      for (const [layerId, geojson] of [...known]) {
        if (present.has(layerId)) continue;
        known.delete(layerId);
        clear(layerId);
        const wasCleared = cleared.delete(layerId);
        // A layer that never held features has nothing to tell the host.
        if (geojson || wasCleared) report({ layerId, featureCount: 0, removed: true });
      }
    },
    /** Forget every layer and cancel pending reports (project switch, teardown). */
    reset(layers: GeoLibreLayer[] = []) {
      for (const layerId of [...timers.keys()]) clear(layerId);
      known.clear();
      cleared.clear();
      for (const layer of layers) known.set(layer.id, layer.geojson);
    },
  };
}
