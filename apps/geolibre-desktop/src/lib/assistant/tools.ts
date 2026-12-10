import {
  DEFAULT_LAYER_STYLE,
  EXTERNAL_READER_FN_RE,
  lexSql,
  OPENFREEMAP_BASEMAPS,
  unquoteSqlSpan,
  useAppStore,
  type GeoLibreLayer,
  type MapViewState,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import type { ModelToolDescriptor } from "@geolibre/processing";
import type { Tool, JSONValue } from "@strands-agents/sdk";
import * as maplibregl from "maplibre-gl";
import { tool } from "@strands-agents/sdk";
import type { FeatureCollection } from "geojson";
import { z } from "zod";
import { projectedGeoJsonCrs } from "../crs-utils";
import { consoleDeps, runConsoleCode } from "../pyodide/pyodide-console";
import { rewriteCloudUrls } from "../sql-cloud-urls";
import { cleanStatement, maskSqlLiterals, runSqlQuery } from "../sql-workspace";
import { createXyzTileUrlTemplate } from "../xyz-url";
import { findNamedTileBasemap, NAMED_TILE_BASEMAPS } from "./basemaps";
import {
  CATALOG_MAX_KEYWORD_CANDIDATES,
  mergeCatalogMatches,
  selectCatalogTools,
  type CatalogMatch,
  type CatalogTool,
} from "./catalog-select";
import {
  describeLayers,
  SQL_GEOMETRY_SOURCE_METADATA_KEY,
  summarizeLayers,
} from "./layer-summary";
import type { AssistantPluginHost } from "./plugin-activation";
import { buildSymbologyStyle } from "./symbology";
import { readRuntimeEnv } from "./provider";
import { guardMapForScript } from "./map-script-guard";
import { resolveSystemOneEndpoint } from "./system-one";
import { typesafeFetch } from "./typesafe-fetch";
import { searchWhiteboxTools } from "../whitebox-tool-search";
import { captureMapViewWithDiagnostics } from "./map-vision-qa";
import { webSearch } from "./web-search";
import {
  generateWorkflowNotebook,
  inspectLayerSanity,
} from "./workflow-verifier";

/** Dependencies the assistant tools need beyond the global store. */
export interface AssistantToolDeps {
  /** Returns the live map controller, or null before the map mounts. */
  getMapController: () => MapEngine | null;
  /**
   * Returns the plugin app API bound to the live map. The Planetary Computer
   * tools add their layers through the panel's control with it, so those layers
   * are listed (and can be restyled) in the panel. When omitted (e.g. in tests)
   * those tools report that the map is not ready.
   */
  getAppApi?: () => GeoLibreAppAPI | null;
  /**
   * Ask the user to approve executing model-generated code before it runs.
   * Resolves true to proceed, false to decline. The assistant can be steered by
   * untrusted content (e.g. `web_search` results, layer attributes) into
   * emitting a `run_python`/`run_maplibre_js` snippet that exfiltrates secrets
   * or mutates the app, so these two tools are gated behind an explicit user
   * confirmation. When omitted (e.g. in tests) code runs without a prompt; the
   * desktop UI always provides it.
   */
  confirmCodeExecution?: (request: {
    tool: "run_python" | "run_maplibre_js";
    code: string;
  }) => Promise<boolean>;
  /**
   * Lets the assistant turn on installed plugins that declare assistant tools
   * (`activate_plugin`). When omitted (e.g. in tests) the tool is not offered.
   */
  plugins?: AssistantPluginHost;
}

/**
 * The algorithms the assistant may place in a Model Builder graph: the same
 * palette the canvas itself offers, so anything a user could drag in, the
 * assistant can wire up — the client vector registry plus the Whitebox catalog
 * snapshot and the WASM manifests.
 *
 * `list_model_algorithms` and `create_model_builder_model` both read this one
 * list, so the ids offered to the model and the ids `buildAssistantModel`
 * resolves cannot drift apart. Imported dynamically to keep the processing
 * registry out of the assistant's initial chunk. The two remote sources degrade
 * independently, matching `ModelBuilderPanel`: losing one still leaves a usable
 * palette built from the other, rather than failing the whole tool call.
 */
async function loadModelToolDescriptors(): Promise<ModelToolDescriptor[]> {
  const [
    {
      VECTOR_TOOLS,
      fetchRemoteWhiteboxCatalogSnapshot,
      listWasmToolManifests,
      mergeWasmToolManifests,
    },
    { buildModelToolCatalog },
  ] = await Promise.all([
    import("@geolibre/processing"),
    import("../model-tool-catalog"),
  ]);
  const [catalogResult, wasmResult] = await Promise.allSettled([
    fetchRemoteWhiteboxCatalogSnapshot(),
    listWasmToolManifests(),
  ]);
  if (catalogResult.status === "rejected") {
    console.warn(
      "[GeoLibre] Assistant could not load the Whitebox catalog:",
      catalogResult.reason
    );
  }
  if (wasmResult.status === "rejected") {
    console.warn(
      "[GeoLibre] Assistant could not enumerate WASM manifests:",
      wasmResult.reason
    );
  }
  return buildModelToolCatalog(
    VECTOR_TOOLS,
    mergeWasmToolManifests(
      catalogResult.status === "fulfilled" ? catalogResult.value : [],
      wasmResult.status === "fulfilled" ? wasmResult.value : []
    )
  );
}

/** The model-facing shape of one algorithm: ports and parameters, no manifest. */
function modelAlgorithmDetail(descriptor: ModelToolDescriptor) {
  return {
    // Qualified, because two registries can define the same bare id and
    // `buildAssistantModel` rejects a colliding one until it is namespaced.
    id: descriptor.key,
    provider: descriptor.provider,
    name: descriptor.name,
    group: descriptor.group,
    description: descriptor.description,
    inputs: descriptor.inputs,
    parameters: descriptor.parameters,
    outputs: descriptor.outputs,
  };
}

/** Full detail for at most this many `list_model_algorithms` search hits. */
const MAX_MODEL_ALGORITHM_MATCHES = 25;

/** Full detail for at most this many `list_whitebox_tools` search hits. */
const MAX_WHITEBOX_MATCHES = 25;

/**
 * Rank the catalog against a search, semantically first and literally after.
 *
 * The two searches answer different questions. The substring filter is exact
 * and free and is the whole answer when the model already knows the catalog's
 * word for something; the Jev lookup understands a description of the operation
 * and is the only thing that answers at all when it does not. Merging them —
 * ranked semantic hits, then everything the filter found — is strictly better
 * than either: over 20 raster requests phrased in the user's own words the
 * filter alone found the right tool 0 times and the merge found it 19 times,
 * 19 of them first, while for single-keyword searches the merge lifted the
 * right tool into first place 15 times out of 20 against the filter's 8.
 *
 * The lookup needs a credential the deployment may not have, so its absence is
 * the ordinary case: `selectCatalogTools` returns null and this degrades to
 * exactly the filter that shipped before it.
 */
async function rankWhiteboxSearch(
  query: string,
  tools: readonly CatalogTool[],
  keywordMatches: readonly CatalogTool[]
): Promise<CatalogMatch[] | null> {
  const endpoint = resolveSystemOneEndpoint(readRuntimeEnv());
  if (!endpoint) return null;
  try {
    return await selectCatalogTools({
      query,
      tools,
      keywordMatches: keywordMatches.slice(0, CATALOG_MAX_KEYWORD_CANDIDATES),
      endpoint,
      fetchImpl: await typesafeFetch(),
    });
  } catch (error) {
    // `selectCatalogTools` resolves rather than throws for every failure it
    // knows about; this covers the transport import, which does not.
    console.warn(
      "[GeoLibre] Assistant catalog selection was unavailable:",
      error
    );
    return null;
  }
}

/** Statement keywords that write data or have side effects. */
const SQL_WRITE_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|REPLACE|ATTACH|DETACH|COPY|EXPORT|IMPORT|INSTALL|LOAD|PRAGMA|VACUUM|CHECKPOINT)\b/;

/**
 * True when a SQL statement is a read-only SELECT/WITH query. Guards both the
 * leading keyword and the body (with string/comment literals masked) so a
 * data-modifying CTE — `WITH x AS (DELETE …) …` — is also rejected.
 */
function isReadOnlySql(sql: string): boolean {
  const cleaned = cleanStatement(sql);
  const head = cleaned.trimStart().toUpperCase();
  if (!head.startsWith("SELECT") && !head.startsWith("WITH")) return false;
  return !SQL_WRITE_KEYWORDS.test(maskSqlLiterals(cleaned).toUpperCase());
}

/**
 * Validate a model-supplied URL before fetching: only http(s), and never a
 * loopback/private/link-local address (guards against AI-directed SSRF to the
 * local sidecar or internal services via prompt injection).
 */
function assertPublicHttpUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Only http(s) URLs are allowed (got ${url.protocol}).`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isPrivate =
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^(0x[0-9a-f]+|\d+)$/i.test(host) ||
    host === "::" ||
    host === "::1" ||
    host.startsWith("::ffff:") || // IPv4-mapped IPv6 (WHATWG normalizes to hex, e.g. ::ffff:7f00:1)
    /^0*:0*:0*:0*:0*:ffff:/i.test(host) ||
    /^64:ff9b:/i.test(host) || // NAT64 IPv6
    /^0\./.test(host) || // 0.0.0.0/8 (incl. 0.0.0.0)
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) || // link-local
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || // 100.64/10 CGNAT
    /^(fc|fd)[0-9a-f]{2}:/.test(host) || // unique-local IPv6
    /^fe[89ab][0-9a-f]:/.test(host); // link-local IPv6
  if (isPrivate) {
    throw new Error(`Refusing to fetch a private/loopback address: ${host}`);
  }
}

const SQL_URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+)/gi;

type AssistantSqlToken =
  | { kind: "word"; value: string }
  | { kind: "string"; value: string }
  | { kind: "punct"; value: string };

function tokenizeAssistantSql(sql: string): AssistantSqlToken[] {
  const tokens: AssistantSqlToken[] = [];
  for (const span of lexSql(sql)) {
    if (span.kind === "line-comment" || span.kind === "block-comment") continue;
    if (span.kind === "single-quoted" || span.kind === "dollar-quoted") {
      tokens.push({ kind: "string", value: unquoteSqlSpan(span) });
      continue;
    }
    if (span.kind === "double-quoted") {
      tokens.push({ kind: "word", value: unquoteSqlSpan(span) });
      continue;
    }
    const text = span.text;
    let i = 0;
    const n = text.length;
    while (i < n) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (/[A-Za-z0-9_.]/.test(ch)) {
        let end = i + 1;
        while (end < n && /[A-Za-z0-9_.]/.test(text[end])) end += 1;
        tokens.push({ kind: "word", value: text.slice(i, end) });
        i = end;
        continue;
      }
      tokens.push({ kind: "punct", value: ch });
      i += 1;
    }
  }
  return tokens;
}

/**
 * Return true when `tokens[nameIdx](...)` is a CTE declaration with a column
 * list (e.g. `WITH sample_scan(n) AS (SELECT 1)` or `AS NOT MATERIALIZED (...)`)
 * rather than an external reader table function call.
 */
function isCteColumnListDeclaration(
  tokens: readonly AssistantSqlToken[],
  openParenIdx: number
): boolean {
  let depth = 1;
  let closeIdx = -1;
  for (let k = openParenIdx + 1; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.kind === "punct") {
      if (t.value === "(") depth += 1;
      else if (t.value === ")") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = k;
          break;
        }
      }
    }
  }
  if (closeIdx === -1) return false;
  let nextIdx = closeIdx + 1;
  const asTok = tokens[nextIdx];
  if (!asTok || asTok.kind !== "word" || asTok.value.toLowerCase() !== "as")
    return false;
  nextIdx += 1;
  // Optional `NOT MATERIALIZED` or `MATERIALIZED` modifier before CTE body `(`.
  const maybeNot = tokens[nextIdx];
  if (maybeNot?.kind === "word" && maybeNot.value.toLowerCase() === "not") {
    nextIdx += 1;
  }
  const maybeMat = tokens[nextIdx];
  if (
    maybeMat?.kind === "word" &&
    maybeMat.value.toLowerCase() === "materialized"
  ) {
    nextIdx += 1;
  }
  const bodyOpen = tokens[nextIdx];
  return Boolean(
    bodyOpen && bodyOpen.kind === "punct" && bodyOpen.value === "("
  );
}

function assertLiteralReaderArguments(sql: string): void {
  const tokens = tokenizeAssistantSql(sql);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== "word") continue;
    const fnName = tok.value.split(".").pop() ?? tok.value;
    if (!EXTERNAL_READER_FN_RE.test(fnName)) continue;
    const open = tokens[i + 1];
    if (!open || open.kind !== "punct" || open.value !== "(") continue;
    if (isCteColumnListDeclaration(tokens, i + 1)) continue;

    // Collect the first argument tokens up to the top-level comma or closing paren.
    const argTokens: AssistantSqlToken[] = [];
    let parenDepth = 0;
    let bracketDepth = 0;
    let closed = false;
    for (let j = i + 2; j < tokens.length; j += 1) {
      const inner = tokens[j];
      if (inner.kind === "punct") {
        if (inner.value === "(") parenDepth += 1;
        else if (inner.value === ")") {
          if (parenDepth === 0 && bracketDepth === 0) {
            closed = true;
            break;
          }
          parenDepth -= 1;
        } else if (inner.value === "[") {
          bracketDepth += 1;
        } else if (inner.value === "]") {
          bracketDepth -= 1;
        } else if (
          inner.value === "," &&
          parenDepth === 0 &&
          bracketDepth === 0
        ) {
          closed = true;
          break;
        }
      }
      argTokens.push(inner);
    }

    if (!closed || argTokens.length === 0) {
      throw new Error(
        "DuckDB reader functions in assistant SQL require plain string literal arguments."
      );
    }

    // Accept either a single plain string literal or a bracketed list of plain
    // string literals so computed expressions like `'http' || '://127.0.0.1'`
    // cannot assemble a private URL past the static URL check.
    const isSingleLiteral =
      argTokens.length === 1 && argTokens[0].kind === "string";
    let isLiteralArray = false;
    if (
      !isSingleLiteral &&
      argTokens.length >= 3 &&
      argTokens[0].kind === "punct" &&
      argTokens[0].value === "[" &&
      argTokens[argTokens.length - 1].kind === "punct" &&
      argTokens[argTokens.length - 1].value === "]"
    ) {
      isLiteralArray = true;
      for (let k = 1; k < argTokens.length - 1; k += 1) {
        const expectedString = (k - 1) % 2 === 0;
        const t = argTokens[k];
        if (
          expectedString
            ? t.kind !== "string"
            : !(t.kind === "punct" && t.value === ",")
        ) {
          isLiteralArray = false;
          break;
        }
      }
      // Reject trailing comma inside list (`['a',]`).
      if (argTokens[argTokens.length - 2].kind !== "string") {
        isLiteralArray = false;
      }
    }

    if (!isSingleLiteral && !isLiteralArray) {
      throw new Error(
        `DuckDB reader ${fnName}() in assistant SQL requires a plain string literal source path.`
      );
    }
  }
}

/**
 * Static SQL pre-flight check for AI-generated statements: rejects non-literal
 * DuckDB reader source expressions (such as string concatenation) and refuses
 * private, loopback, metadata, or non-HTTP(S) URLs (including after expanding
 * `s3://`, `gs://`, and `az://` cloud shorthands). This is a static check only:
 * HTTP redirects and DNS names that resolve to private addresses are not
 * checked here.
 */
export function assertPublicSqlRemoteUrls(sql: string): void {
  assertLiteralReaderArguments(sql);
  const rewritten = rewriteCloudUrls(sql);
  for (const candidateSql of [sql, rewritten]) {
    for (const match of candidateSql.matchAll(SQL_URL_RE)) {
      const raw = match[1].replace(/[;,]+$/, "");
      if (candidateSql === sql && /^(?:s3|gs|az):\/\//i.test(raw)) {
        // Re-validated below after rewriteCloudUrls expands it to HTTPS.
        continue;
      }
      assertPublicHttpUrl(raw);
    }
  }
}

/**
 * Read a response body as text, aborting once `maxBytes` is exceeded — so an
 * over-large (or Content-Length–less) response can't buffer unbounded into
 * memory before the size check.
 */
async function readTextCapped(
  response: Response,
  maxBytes: number
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (text.length > maxBytes) throw new Error("Response too large.");
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response too large (> ${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  }
  return new TextDecoder().decode(
    chunks.length === 1 ? chunks[0] : concatBytes(chunks, total)
  );
}

/** Concatenate byte chunks into one buffer. */
function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Resolve a layer by id first, then case-insensitive name match. */
function resolveLayer(reference: string): GeoLibreLayer | null {
  const layers = useAppStore.getState().layers;
  const byId = layers.find((layer) => layer.id === reference);
  if (byId) return byId;
  const target = reference.trim().toLowerCase();
  const exact = layers.find((layer) => layer.name.toLowerCase() === target);
  if (exact) return exact;
  // Only fall back to a substring match for references long enough to be
  // meaningful, so a 1–2 char string can't match an arbitrary layer.
  if (target.length < 3) return null;
  return (
    layers.find((layer) => layer.name.toLowerCase().includes(target)) ?? null
  );
}

/** Resolve a basemap name/id/url to a style URL via the known presets. */
function resolveBasemap(reference: string): string | null {
  const target = reference.trim().toLowerCase();
  if (target.startsWith("http")) {
    // Only accept https style URLs; an http style could mix-content fail and is
    // a needless freeform-URL surface.
    return target.startsWith("https://") ? reference.trim() : null;
  }
  const preset = OPENFREEMAP_BASEMAPS.find(
    (basemap) =>
      basemap.id.toLowerCase() === target ||
      basemap.name.toLowerCase() === target
  );
  return preset?.styleUrl ?? null;
}

/** Validate that a fetched payload is GeoJSON the store can ingest. */
function asFeatureCollection(data: unknown): FeatureCollection {
  const value = data as { type?: string; features?: unknown };
  if (value?.type === "FeatureCollection" && Array.isArray(value.features)) {
    return value as FeatureCollection;
  }
  if (value?.type === "Feature") {
    return { type: "FeatureCollection", features: [value as never] };
  }
  throw new Error("URL did not return a GeoJSON Feature or FeatureCollection.");
}

/** Camera fields `set_view` accepts, named like the MCP server's `set_view`. */
export interface SetViewInput {
  center?: number[];
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

/**
 * Merge a `set_view` request into the current camera. Omitted fields keep their
 * current value; zoom is clamped to [0, 24] and pitch to [0, 85], matching the
 * MCP server's `set_view`, so an out-of-range model guess still lands somewhere
 * sensible instead of failing. A stale `bbox` is dropped once the center or
 * zoom moves, since it would no longer describe the visible extent.
 *
 * @param current The camera the map shows now.
 * @param input The fields to change.
 * @returns The camera to apply.
 */
export function resolveSetView(
  current: MapViewState,
  input: SetViewInput
): MapViewState {
  const next: MapViewState = { ...current };
  if (input.center !== undefined) {
    const [lng, lat] = input.center;
    next.center = [lng, lat];
  }
  if (input.zoom !== undefined)
    next.zoom = Math.min(24, Math.max(0, input.zoom));
  if (input.bearing !== undefined) next.bearing = input.bearing;
  if (input.pitch !== undefined)
    next.pitch = Math.min(85, Math.max(0, input.pitch));
  if (input.center !== undefined || input.zoom !== undefined) delete next.bbox;
  return next;
}

/** True when two cameras show the same view, within float noise. */
function sameCamera(a: MapViewState, b: MapViewState): boolean {
  const close = (x: number, y: number) => Math.abs(x - y) < 1e-9;
  // Bearings are angles: 360 and 0 face the same way.
  const turn = Math.abs(
    ((((a.bearing - b.bearing + 180) % 360) + 360) % 360) - 180
  );
  return (
    close(a.center[0], b.center[0]) &&
    close(a.center[1], b.center[1]) &&
    close(a.zoom, b.zoom) &&
    turn < 1e-9 &&
    close(a.pitch, b.pitch)
  );
}

/** A camera reduced to the fields `set_view` reports back to the model. */
function cameraSummary(view: MapViewState) {
  const [lng, lat] = view.center;
  // Panning across the antimeridian with world copies leaves the longitude
  // outside [-180, 180]; wrap it so a reported view is valid set_view input.
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  return {
    center: [wrapped, lat] as [number, number],
    zoom: view.zoom,
    bearing: view.bearing,
    pitch: view.pitch,
  };
}

/**
 * Build the GeoLibre-native tool set the Strands agent can call. Every tool acts
 * through the Zustand store, the SQL Workspace, or the symbology helpers — never
 * by mutating MapLibre directly — so all changes flow through the app's one-way
 * data flow and are covered by undo/redo.
 *
 * Plugin-contributed tools are not included: the agent scopes those separately
 * (see `tool-scope.ts`), since they may be deferred behind `load_plugin_tools`.
 *
 * @param deps Map-controller accessor for camera tools.
 * @returns The host tools, which are always sent to the model.
 */
export function createHostAssistantTools(deps: AssistantToolDeps): Tool[] {
  const store = () => useAppStore.getState();
  // Tool results are serialized to the model; the data we return is JSON-safe by
  // construction, so this asserts the shape against Strands' strict JSONValue.
  const json = (value: unknown): JSONValue => value as JSONValue;
  // Shared Pyodide scripting context for run_python (exposes the `geolibre`
  // facade that drives the live map).
  const pyDeps = consoleDeps(deps.getMapController);

  /**
   * Gate model-authored code behind the user's confirmation hook. Returns true
   * when execution may proceed (approved, or no hook configured).
   */
  const approveCodeExecution = (
    toolName: "run_python" | "run_maplibre_js",
    code: string
  ): Promise<boolean> =>
    deps.confirmCodeExecution
      ? deps.confirmCodeExecution({ tool: toolName, code })
      : Promise.resolve(true);

  /** The current map viewport as [west, south, east, north], or null. */
  const viewBbox = (): [number, number, number, number] | null =>
    deps.getMapController()?.getViewBounds() ?? null;

  // Lazily load the shared processing executor (Phase 2). It pulls in the
  // algorithm registries (Turf, DuckDB), so it is imported only when used.
  type WhiteboxToolSummary = {
    id: string;
    name: string;
    category: string;
    description: string;
    parameters: unknown[];
  };
  type ScriptingHandlers = {
    listAlgorithms: () => unknown;
    runAlgorithm: (input: {
      id: string;
      params: Record<string, unknown>;
    }) => Promise<{ logs?: string[]; resultLayerIds?: string[] }>;
    listWhiteboxTools: () => Promise<WhiteboxToolSummary[]>;
    runWhiteboxTool: (input: {
      id: string;
      params: Record<string, unknown>;
    }) => Promise<{ logs?: string[]; resultLayerIds?: string[] }>;
  };
  let scriptingPromise: Promise<ScriptingHandlers> | null = null;
  const getScripting = (): Promise<ScriptingHandlers> => {
    scriptingPromise ??= import("../scripting/scriptingApi").then(
      ({ createScriptingHandlers }) =>
        createScriptingHandlers({
          getController: deps.getMapController,
        }) as unknown as ScriptingHandlers
    );
    return scriptingPromise;
  };

  const listLayers = tool({
    name: "list_layers",
    description:
      "List the layers currently loaded in the map, with their id, type, geometry, feature count, attribute field names, and the SQL table name (sqlTable) to use in run_sql; sqlTable is null for layers that cannot be queried. Call this before referring to a layer.",
    inputSchema: z.object({}),
    callback: () => json({ layers: summarizeLayers(store().layers) }),
  });

  const runSql = tool({
    name: "run_sql",
    description:
      "Run a single read-only DuckDB Spatial SQL statement against the loaded layers (use the SQL table names from list_layers) and/or remote files. Returns column names, the row count, and a small preview. Set add_as_layer to add a geometry result to the map. A geometry result that reads no layer, table or file comes back with geometrySource 'literal' and a warning: its geometry was typed into the SQL, so never present it as data.",
    inputSchema: z.object({
      sql: z
        .string()
        .describe("A single SELECT statement (no trailing semicolon needed)."),
      add_as_layer: z
        .boolean()
        .optional()
        .describe(
          "When the result has geometry, add it to the map as a new layer."
        ),
      layer_name: z
        .string()
        .optional()
        .describe("Name for the added layer (when add_as_layer is true)."),
    }),
    callback: async (input) => {
      if (!isReadOnlySql(input.sql)) {
        throw new Error("Only read-only SELECT/WITH queries are allowed.");
      }
      assertPublicSqlRemoteUrls(input.sql);
      const result = await runSqlQuery(input.sql, store().layers, undefined, {
        validateRemoteUrl: assertPublicHttpUrl,
      });
      // An empty source list means the query reads no layer, table or file, so
      // its geometry was typed into the SQL (ST_Point(...), a WKT literal)
      // rather than queried. Still allowed, since "drop a point at Bangkok" is a
      // fair request, but flagged so neither the model nor a later tool call
      // mistakes the result for real data (issue #2582).
      const literalGeometry =
        Boolean(result.geojson) && result.dataSources?.length === 0;
      let addedLayerId: string | null = null;
      if (input.add_as_layer && result.geojson) {
        addedLayerId = store().addGeoJsonLayer(
          input.layer_name?.trim() || "SQL result",
          result.geojson
        );
        if (literalGeometry) {
          const layer = store().layers.find(
            (entry) => entry.id === addedLayerId
          );
          store().updateLayer(addedLayerId, {
            metadata: {
              ...layer?.metadata,
              [SQL_GEOMETRY_SOURCE_METADATA_KEY]: "literal",
            },
          });
        }
      }
      return json({
        columns: result.columns,
        rowCount: result.rowCount,
        hasGeometry: Boolean(result.geojson),
        ...(result.geojson && result.dataSources
          ? { dataSources: result.dataSources }
          : {}),
        ...(literalGeometry
          ? {
              geometrySource: "literal",
              warning:
                "This query reads no loaded layer, table or file: its geometry comes from literal values written into the SQL, not from queried data. Do not present it as data.",
            }
          : {}),
        preview: result.rows.slice(0, 10),
        addedLayerId,
      });
    },
  });

  const addLayerFromUrl = tool({
    name: "add_layer_from_url",
    description:
      "Fetch a public GeoJSON URL and add it to the map as a new vector layer.",
    inputSchema: z.object({
      url: z.string().describe("A public URL returning GeoJSON."),
      name: z.string().optional().describe("Optional layer name."),
    }),
    callback: async (input) => {
      assertPublicHttpUrl(input.url);
      const MAX_BYTES = 100 * 1024 * 1024; // 100 MB guard against OOM.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await fetch(input.url, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(
            `Fetch failed: ${response.status} ${response.statusText}`
          );
        }
        // Check the advertised length first (cheap), then stream the body with
        // a hard byte cap — Content-Length is optional and bypassable.
        const length = response.headers.get("content-length");
        if (length && Number(length) > MAX_BYTES) {
          throw new Error(`Response too large (${length} bytes).`);
        }
        const parsed = asFeatureCollection(
          JSON.parse(await readTextCapped(response, MAX_BYTES))
        );
        // A projected GeoJSON declares a non-WGS84 CRS via a legacy top-level
        // `crs` member; reproject to WGS84 so MapLibre receives lon/lat. The
        // DuckDB loader is pulled in only when such a member is present.
        const sourceCrs = projectedGeoJsonCrs(parsed);
        const geojson = sourceCrs
          ? await (
              await import("../duckdb-vector-loader")
            ).reprojectFeatureCollectionToWgs84(parsed, sourceCrs)
          : parsed;
        const name =
          input.name?.trim() ||
          input.url.split("/").pop()?.split("?")[0] ||
          "Remote layer";
        const id = store().addGeoJsonLayer(name, geojson, input.url);
        return json({
          addedLayerId: id,
          name,
          featureCount: geojson.features.length,
        });
      } finally {
        clearTimeout(timeout);
      }
    },
  });

  const removeLayer = tool({
    name: "remove_layer",
    description: "Remove a layer from the map by name or id.",
    inputSchema: z.object({
      layer: z.string().describe("Layer name or id."),
    }),
    callback: (input) => {
      const layer = resolveLayer(input.layer);
      if (!layer) throw new Error(`No layer matching "${input.layer}".`);
      store().removeLayer(layer.id);
      return json({ removedLayerId: layer.id, name: layer.name });
    },
  });

  const setLayerVisibility = tool({
    name: "set_layer_visibility",
    description: "Show or hide a layer by name or id.",
    inputSchema: z.object({
      layer: z.string().describe("Layer name or id."),
      visible: z.boolean(),
    }),
    callback: (input) => {
      const layer = resolveLayer(input.layer);
      if (!layer) throw new Error(`No layer matching "${input.layer}".`);
      store().setLayerVisibility(layer.id, input.visible);
      return json({ layerId: layer.id, visible: input.visible });
    },
  });

  const setLayerOpacity = tool({
    name: "set_layer_opacity",
    description:
      "Set a layer's opacity (0 transparent to 1 opaque) by name or id.",
    inputSchema: z.object({
      layer: z.string().describe("Layer name or id."),
      opacity: z.number().min(0).max(1),
    }),
    callback: (input) => {
      const layer = resolveLayer(input.layer);
      if (!layer) throw new Error(`No layer matching "${input.layer}".`);
      store().setLayerOpacity(layer.id, input.opacity);
      return json({ layerId: layer.id, opacity: input.opacity });
    },
  });

  const addTileLayer = tool({
    name: "add_tile_layer",
    description: `Add an XYZ raster tile basemap/layer to the map. Use a known name (${NAMED_TILE_BASEMAPS.map(
      (basemap) => basemap.id
    ).join(
      ", "
    )}) or a custom XYZ url template containing {z}/{x}/{y}. The layer is placed underneath existing layers so it acts as a basemap.`,
    inputSchema: z.object({
      basemap: z
        .string()
        .optional()
        .describe(
          `Known basemap name, one of: ${NAMED_TILE_BASEMAPS.map(
            (basemap) => basemap.id
          ).join(", ")}.`
        ),
      url: z
        .string()
        .optional()
        .describe(
          "Custom XYZ tile URL template with {z}, {x}, {y} placeholders."
        ),
      name: z.string().optional(),
      attribution: z.string().optional(),
    }),
    callback: (input) => {
      let url = input.url?.trim();
      let name = input.name?.trim();
      let attribution = input.attribution?.trim();
      if (input.basemap?.trim()) {
        const found = findNamedTileBasemap(input.basemap);
        if (found) {
          url = url || found.url;
          name = name || found.label;
          attribution = attribution || found.attribution;
        } else if (!url) {
          throw new Error(
            `Unknown basemap "${
              input.basemap
            }". Known: ${NAMED_TILE_BASEMAPS.map((basemap) => basemap.id).join(
              ", "
            )} — or pass a url.`
          );
        }
      }
      if (!url) {
        throw new Error(
          "Provide a known basemap name or an XYZ url template with {z}/{x}/{y}."
        );
      }
      assertPublicHttpUrl(url);
      const tileUrl = createXyzTileUrlTemplate(url);
      const layer: GeoLibreLayer = {
        id: crypto.randomUUID(),
        name: name || "Tile layer",
        type: "xyz",
        source: {
          type: "raster",
          tiles: [tileUrl.renderUrl],
          tileSize: 256,
          url: tileUrl.originalUrl,
          ...(attribution ? { attribution } : {}),
        },
        visible: true,
        opacity: 1,
        style: { ...DEFAULT_LAYER_STYLE },
        metadata: { sourceKind: "xyz-url" },
      };
      // Insert at the bottom of the stack (index 0) so imagery sits under data.
      const bottomBeforeId = store().layers[0]?.id ?? null;
      store().addLayer(layer, bottomBeforeId);
      return json({
        addedLayerId: layer.id,
        name: layer.name,
        url: tileUrl.originalUrl,
      });
    },
  });

  const webSearchTool = tool({
    name: "web_search",
    description:
      "Search the web for current information (news, recent data, documentation). Returns top results with title, url, and snippet, plus a short answer when available. Supports explicitly selected Parallel via the managed proxy, Tavily with TAVILY_API_KEY, or best-effort DuckDuckGo.",
    inputSchema: z.object({
      query: z.string().describe("The search query."),
    }),
    callback: async (input, context) => {
      const signal = context?.cancelSignal;
      try {
        const response = await webSearch(input.query, undefined, signal);
        if (signal?.aborted) {
          throw (
            signal.reason ?? new DOMException("Search cancelled", "AbortError")
          );
        }
        return json({
          provider: response.provider,
          answer: response.answer ?? null,
          results: response.results.slice(0, 8),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        // Don't surface a raw fetch/CORS error as a tool crash — tell the model
        // search is unavailable so it can fall back gracefully.
        return json({
          error:
            "Web search is unavailable. Check the selected search provider and proxy, or configure TAVILY_API_KEY in Settings → Environment variables.",
          detail: error instanceof Error ? error.message : String(error),
          results: [],
        });
      }
    },
  });

  const setBasemap = tool({
    name: "set_basemap",
    description: `Switch the basemap. Accepts a known name (${OPENFREEMAP_BASEMAPS.map(
      (basemap) => basemap.id
    ).join(", ")}) or a full style URL.`,
    inputSchema: z.object({
      basemap: z.string().describe("A basemap name/id or a style URL."),
    }),
    callback: (input) => {
      const styleUrl = resolveBasemap(input.basemap);
      if (!styleUrl) throw new Error(`Unknown basemap "${input.basemap}".`);
      if (/^https?:\/\//i.test(styleUrl)) {
        assertPublicHttpUrl(styleUrl);
      }
      store().setBasemapStyleUrl(styleUrl);
      return json({ basemap: styleUrl });
    },
  });

  const zoomTo = tool({
    name: "zoom_to",
    description:
      "Move the camera to fit a layer (by name or id) or an explicit bounding box [west, south, east, north].",
    inputSchema: z
      .object({
        layer: z.string().optional().describe("Layer name or id to fit."),
        bbox: z
          .array(z.number())
          .length(4)
          .optional()
          .describe("Bounding box [west, south, east, north] in WGS84."),
      })
      .refine(
        (value) => value.layer !== undefined || value.bbox !== undefined,
        {
          message: "Provide either a layer or a bbox.",
        }
      ),
    callback: (input) => {
      const controller = deps.getMapController();
      if (!controller) throw new Error("The map is not ready yet.");
      if (input.bbox) {
        controller.fitBounds(input.bbox as [number, number, number, number]);
        return json({ fit: "bbox", bbox: input.bbox });
      }
      if (input.layer) {
        const layer = resolveLayer(input.layer);
        if (!layer) throw new Error(`No layer matching "${input.layer}".`);
        controller.fitLayer(layer);
        return json({ fit: "layer", layerId: layer.id });
      }
      throw new Error("Provide either a layer or a bbox.");
    },
  });

  const setView = tool({
    name: "set_view",
    description:
      "Move the camera to an exact position: center the map on [longitude, latitude], set the zoom level, and optionally rotate (bearing) or tilt (pitch). Omitted fields keep their current value. Use this for requests like 'center on 40.7, -74.0 at zoom 12' or 'tilt the map 60 degrees'; use zoom_to to frame a layer or a bounding box instead. Returns the new camera and the previous one, so a later 'go back' can restore it with another set_view.",
    inputSchema: z
      .object({
        // A plain array, not z.tuple: some providers (Gemini) reject the
        // tuple form (`prefixItems`) in a function-call schema.
        center: z
          .array(z.number())
          .length(2)
          .refine(([lng, lat]) => Math.abs(lng) <= 180 && Math.abs(lat) <= 90, {
            message:
              "center must be [longitude, latitude] within [-180, 180] and [-90, 90].",
          })
          .optional()
          .describe(
            "[longitude, latitude] in WGS84. Note the order: longitude first."
          ),
        zoom: z
          .number()
          .optional()
          .describe(
            "Zoom level, 0 (whole world) to 24 (building); about 10 is a city."
          ),
        bearing: z
          .number()
          .optional()
          .describe("Rotation in degrees clockwise from north; 0 is north-up."),
        pitch: z
          .number()
          .optional()
          .describe("Tilt in degrees, 0 (straight down) to 85."),
      })
      .refine(
        (value) =>
          value.center !== undefined ||
          value.zoom !== undefined ||
          value.bearing !== undefined ||
          value.pitch !== undefined,
        { message: "Provide at least one of center, zoom, bearing, or pitch." }
      ),
    callback: async (input) => {
      const controller = deps.getMapController();
      if (!controller) throw new Error("The map is not ready yet.");
      const previous = controller.readView();
      const target = resolveSetView(previous, input);
      await controller.applyView(target);
      const view = controller.readView();
      // An engine skips the jump while the user is dragging the map, and Map
      // preferences can clamp the request back to where the camera already is;
      // report that instead of letting the model claim a move that did not happen.
      if (!sameCamera(target, previous) && sameCamera(view, previous)) {
        throw new Error(
          "The map did not move. It may be mid-drag, or the requested view is outside the limits set in Map preferences. Try again or pick another view."
        );
      }
      return json({
        view: cameraSummary(view),
        previous: cameraSummary(previous),
      });
    },
  });

  const runPython = tool({
    name: "run_python",
    description:
      "Run a Python snippet in the in-app Pyodide runtime for data/compute tasks (numpy, pandas, etc.). A `geolibre` object is in scope to drive the live map, e.g. `geolibre.get_center()` or `geolibre.add_geojson(data, name=\"Layer\")`; `await geolibre.load_package('geopandas')` installs packages. Returns captured stdout and the repr of the last expression. The first call boots the Python runtime and can take several seconds. Prefer run_sql for querying layer attributes.",
    inputSchema: z.object({
      code: z.string().describe("Python source to execute."),
    }),
    callback: async (input) => {
      if (!(await approveCodeExecution("run_python", input.code))) {
        return json({
          output: "",
          error: "The user declined to run this Python code.",
        });
      }
      const result = await runConsoleCode(pyDeps, input.code);
      // Cap stdout so a snippet printing megabytes can't blow the model's
      // context window on the next turn.
      const MAX_OUTPUT = 8000;
      const output =
        result.output.length > MAX_OUTPUT
          ? `${result.output.slice(0, MAX_OUTPUT)}\n[truncated]`
          : result.output;
      return json({ output, error: result.error });
    },
  });

  const runMaplibreJs = tool({
    name: "run_maplibre_js",
    description:
      "Fallback for tasks with no dedicated tool (e.g. globe projection, terrain, sky, custom paint/layout properties, controls, markers). Runs a small JavaScript snippet against the live map. The snippet is a function body with `map` (the MapLibre GL JS map) and `maplibregl` (the MapLibre GL JS module, e.g. `maplibregl.TerrainControl`, `maplibregl.Marker`) in scope, and may `return` a JSON-serializable value. Example — switch to globe: `map.setProjection({ type: 'globe' })`. Prefer dedicated tools when one exists; changes made here bypass the store and are NOT undoable. map.setStyle() and map.remove() are blocked: use set_basemap to change the basemap and remove_layer to remove a layer.",
    inputSchema: z.object({
      code: z
        .string()
        .describe(
          "JavaScript function body; `map` and `maplibregl` are in scope."
        ),
    }),
    callback: async (input) => {
      if (!(await approveCodeExecution("run_maplibre_js", input.code))) {
        return json({
          ok: false,
          error: "The user declined to run this code.",
        });
      }
      const map = deps.getMapController()?.getMap();
      if (!map) throw new Error("The map is not ready yet.");
      const run = new Function("map", "maplibregl", input.code) as (
        map: unknown,
        maplibregl: unknown
      ) => unknown;
      // Whole-map mutations (setStyle, remove) are blocked: they bypass the
      // store, so the Layers panel and undo would stop matching the map.
      const result = run(guardMapForScript(map), maplibregl);
      // Coerce to a JSON-safe value so non-serializable returns (e.g. the map
      // object itself) don't blow up the tool result.
      let safe: JSONValue = null;
      try {
        safe = JSON.parse(JSON.stringify(result ?? null)) as JSONValue;
      } catch {
        safe = String(result);
      }
      return json({ ok: true, result: safe });
    },
  });

  const applySymbology = tool({
    name: "apply_symbology",
    description:
      "Color a vector layer by one of its attribute fields using a graduated (numeric) or categorized (text) color ramp. Use list_layers to find field names and color ramps like reds, blues, viridis. For thresholds fixed by an external standard (air-quality bands, agency severity levels), pass `breaks` instead of class_count/scheme. Returns the stops actually applied, which can be fewer than the classes asked for.",
    inputSchema: z.object({
      layer: z.string().describe("Layer name or id."),
      property: z.string().describe("Attribute field to style by."),
      mode: z.enum(["graduated", "categorized"]),
      color_ramp: z
        .string()
        .optional()
        .describe("Color ramp id (e.g. reds, viridis)."),
      class_count: z
        .number()
        .optional()
        .describe("Number of classes for graduated mode."),
      scheme: z.enum(["equal-interval", "quantile"]).optional(),
      breaks: z
        .array(z.number())
        .optional()
        .describe(
          "Explicit class lower bounds for graduated mode, e.g. [0, 25, 37, 50, 90]. Overrides class_count and scheme. Each value opens a class that runs up to the next one; the last class is open-ended above. At least two distinct values are required; past 12 the map still paints every break but the Style panel's class count reads 12."
        ),
    }),
    callback: (input) => {
      const layer = resolveLayer(input.layer);
      if (!layer) throw new Error(`No layer matching "${input.layer}".`);
      const style = buildSymbologyStyle(layer, {
        mode: input.mode,
        property: input.property,
        colorRamp: input.color_ramp,
        classCount: input.class_count,
        scheme: input.scheme,
        breaks: input.breaks,
      });
      store().setLayerStyle(layer.id, style);
      const stops = style.vectorStyleStops ?? [];
      // Report the stops, not just how many there are: duplicate breaks collapse
      // (see createGraduatedClassBreaks), so a request for 5 classes can land on
      // 3, and explicit breaks are worth echoing back so the caller can confirm
      // the thresholds that reached the map are the ones it asked for.
      return json({
        layerId: layer.id,
        mode: input.mode,
        property: input.property,
        classes: stops.length,
        stops: stops.map((stop) => ({ value: stop.value, color: stop.color })),
      });
    },
  });

  const listAlgorithms = tool({
    name: "list_algorithms",
    description:
      "List the available client-side processing algorithms (vector geometry/overlay tools like buffer, clip, dissolve, intersection, difference, union, spatial-join, summarize-within; spatial-statistics tools; and the discrete-global-grid tools dggs-grid and dggs-bin, which build H3, S2, A5, DGGRID and DGGAL grids through their dggsType parameter, plus dggs-compact, which compacts or expands an existing cell layer for H3, S2, A5 and DGGAL but not DGGRID — there is no separate h3-grid id) with their id, name, group, and typed parameters. Call this before run_algorithm. These are vector-only — for raster work (hydrology, terrain, LiDAR, image processing) use list_whitebox_tools and run_whitebox_tool instead.",
    inputSchema: z.object({}),
    callback: async () =>
      json({ algorithms: (await getScripting()).listAlgorithms() }),
  });

  const runAlgorithm = tool({
    name: "run_algorithm",
    description:
      "Run a processing algorithm by id (from list_algorithms) and add its result as a new layer. `params` is an object keyed by parameter id; a 'layer' parameter takes a layer id (from list_layers). Build a pipeline by running one algorithm, then passing its returned result layer id into the next. Returns the run log and the new layer id(s).",
    inputSchema: z.object({
      id: z
        .string()
        .describe("Algorithm id, e.g. 'buffer', 'clip', 'dissolve'."),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Parameter values keyed by parameter id; layer params take a layer id."
        ),
    }),
    callback: async (input) => {
      const result = await (
        await getScripting()
      ).runAlgorithm({
        id: input.id,
        params: (input.params as Record<string, unknown>) ?? {},
      });
      return json({
        logs: result.logs ?? [],
        resultLayerIds: result.resultLayerIds ?? [],
      });
    },
  });

  const listWhiteboxTools = tool({
    name: "list_whitebox_tools",
    description:
      "List Whitebox raster/terrain tools that can run in the browser (hydrology such as fill_depressions, d8_pointer, flow accumulation and extract_streams; terrain such as slope, aspect, hillshade; LiDAR; image processing; raster↔vector conversion) with their exact parameter names, kinds and defaults. The catalog runs to ~1000 tools, so always pass `search`; without it you get the category names to search within. `search` is matched both literally and by meaning, so describe the operation in a phrase ('remove sinks from a DEM so water drains off the edge') rather than guessing one keyword — a description finds tools whose names share no words with it. Results are ranked best-first and each carries a `match` of 'semantic' or 'keyword'. Call this before run_whitebox_tool.",
    inputSchema: z.object({
      search: z
        .string()
        .optional()
        .describe(
          "What you are looking for: a description of the operation ('separate bare earth returns from vegetation in a point cloud') or a keyword ('slope')."
        ),
    }),
    callback: async (input) => {
      const tools = await (await getScripting()).listWhiteboxTools();
      const query = input.search?.trim();
      if (query) {
        // Shared with the Whitebox toolbox dialog's filter box: a name match
        // always outranks a tool that merely mentions the query in its summary.
        const keywordMatches = searchWhiteboxTools(tools, query, (item) => ({
          name: `${item.name} ${item.id} ${item.category}`,
          identifiers: [item.id, item.name],
          summary: item.description,
        }));
        const selected = await rankWhiteboxSearch(query, tools, keywordMatches);
        const merged = mergeCatalogMatches(
          selected,
          keywordMatches,
          tools,
          MAX_WHITEBOX_MATCHES
        );
        return json({ search: query, selected: selected !== null, ...merged });
      }
      // ~1000 tools with full parameter lists is far too much to serialize, so
      // an unfiltered call returns the categories to search within instead.
      const categories = new Map<string, number>();
      for (const item of tools) {
        categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
      }
      return json({
        total: tools.length,
        categories: [...categories]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([category, count]) => ({ category, tools: count })),
        hint: "Call again with `search` to get exact ids and parameters. A phrase describing the operation ('extract the stream network from a DEM') searches the catalog by meaning; a category or tool name still matches literally.",
      });
    },
  });

  const runWhiteboxTool = tool({
    name: "run_whitebox_tool",
    description:
      "Run a Whitebox tool by id (from list_whitebox_tools) in the browser via WASM and add its results as new layers. `params` is keyed by the tool's exact parameter names; a raster/vector input parameter takes a layer id (from list_layers). Chain steps by feeding one run's returned result layer id into the next. Returns the run log and the new layer id(s).",
    inputSchema: z.object({
      id: z
        .string()
        .describe("Whitebox tool id, e.g. 'fill_depressions', 'slope'."),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Parameter values keyed by parameter name; input parameters take a layer id."
        ),
    }),
    callback: async (input) => {
      const result = await (
        await getScripting()
      ).runWhiteboxTool({ id: input.id, params: input.params ?? {} });
      return json({
        logs: result.logs ?? [],
        resultLayerIds: result.resultLayerIds ?? [],
      });
    },
  });

  const listModelAlgorithms = tool({
    name: "list_model_algorithms",
    description:
      "List algorithms that can be placed in Model Builder — client-side vector tools plus the full Whitebox/raster catalog (hydrology, terrain, LiDAR, image processing) — with their exact input-port and parameter ids. The catalog runs to ~1000 tools, so pass `search` to filter by name, id or group ('stream', 'flow accumulation', 'hydro', 'terrain'); without it you get the vector tools in full plus the Whitebox group names to search within. Call this before create_model_builder_model and use the exact ids it returns.",
    inputSchema: z.object({
      search: z
        .string()
        .optional()
        .describe(
          "Filter by tool name, id or group, e.g. 'stream' or 'hydrology'."
        ),
    }),
    callback: async (input) => {
      const [catalog, { searchModelTools }] = await Promise.all([
        loadModelToolDescriptors(),
        import("../model-tool-catalog"),
      ]);
      const query = input.search?.trim();
      if (query) {
        const matches = searchModelTools(catalog, query);
        return json({
          search: query,
          matched: matches.length,
          // Enough for the model to pick from without flooding the context; a
          // narrower search is the way to see the rest.
          truncated: matches.length > MAX_MODEL_ALGORITHM_MATCHES,
          algorithms: matches
            .slice(0, MAX_MODEL_ALGORITHM_MATCHES)
            .map(modelAlgorithmDetail),
        });
      }
      // Unfiltered, the Whitebox half is far too large to serialize, so it is
      // summarized to its groups. Searching one of those group names returns
      // the tools inside it with full ports and parameters.
      const groups = new Map<string, number>();
      for (const descriptor of catalog) {
        if (descriptor.provider === "vector") continue;
        groups.set(descriptor.group, (groups.get(descriptor.group) ?? 0) + 1);
      }
      return json({
        algorithms: catalog
          .filter((d) => d.provider === "vector")
          .map(modelAlgorithmDetail),
        rasterGroups: [...groups]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([group, tools]) => ({ group, tools })),
        hint: "Raster/Whitebox tools are summarized by group. Call again with `search` (a group name, a tool name, or a keyword like 'stream') to get their exact ids, ports and parameters.",
      });
    },
  });

  const createModelBuilderModel = tool({
    name: "create_model_builder_model",
    description:
      "Create, save, and open an editable Model Builder workflow. Steps can mix client-side vector tools and Whitebox/raster tools, so a raster chain (e.g. fill depressions → flow accumulation → extract streams → raster-to-vector) is a valid model. Inputs and steps use unique short keys. Each step's inputs maps an algorithm input-port id to an earlier input/step key; parameters holds non-layer settings. Outputs name results to add to the map. Call list_model_algorithms first and use the exact ids it returns; the model is always saved, but Model Builder asks before replacing unsaved canvas work or a running job.",
    inputSchema: z.object({
      name: z.string(),
      inputs: z.array(
        z.object({
          key: z.string(),
          layer: z
            .string()
            .describe("Layer id (from list_layers), or the layer's name."),
        })
      ),
      steps: z.array(
        z.object({
          key: z.string(),
          algorithm: z
            .string()
            .describe(
              "Algorithm id from list_model_algorithms, e.g. 'vector:buffer'."
            ),
          parameters: z.record(z.string(), z.unknown()).optional(),
          inputs: z
            .record(z.string(), z.string())
            .describe(
              "Maps an input-port id to an earlier input or step key. A step whose tool has several outputs must name the port too, as 'stepKey.portId'."
            ),
        })
      ),
      outputs: z.array(
        z.object({
          source: z
            .string()
            .describe(
              "The step key whose result to add to the map, or 'stepKey.portId' when the tool has several outputs."
            ),
          name: z.string(),
        })
      ),
    }),
    callback: async (input) => {
      // Loaded here rather than at module scope so `@geolibre/processing` —
      // which `model-builder` imports for its graph helpers — stays out of the
      // assistant's initial chunk, the same reason `getScripting` defers it.
      const [{ buildAssistantModel }, descriptors] = await Promise.all([
        import("./model-builder"),
        loadModelToolDescriptors(),
      ]);
      // Read the layers only once the catalog has loaded: the first call fetches
      // the Whitebox snapshot and WASM manifests, and a layer added or renamed
      // in that window would otherwise be validated against a stale list.
      const model = buildAssistantModel(input, store().layers, descriptors);
      store().saveModel(model);
      store().setModelBuilderRequestedModelId(model.id);
      store().setModelBuilderOpen(true);
      return json({
        modelId: model.id,
        name: model.name,
        nodes: model.graph?.nodes.length ?? 0,
        edges: model.graph?.edges.length ?? 0,
        saved: true,
        // The panel is opened here, but it loads the model from an effect that
        // first asks about unsaved canvas work or a run in flight. That answer
        // arrives long after this result, so claiming the model is on screen
        // would let the assistant report an outcome the user may have declined.
        builderOpened: true,
      });
    },
  });

  /** Planetary Computer search filters shared by the STAC tools. */
  const stacSearchFields = {
    collection: z
      .string()
      .describe("STAC collection id, e.g. 'sentinel-2-l2a'."),
    bbox: z
      .array(z.number())
      .length(4)
      .optional()
      .describe(
        "[west, south, east, north]. A search defaults to the current view; a mosaic is not limited to the view and uses a bbox only as the layer's extent."
      ),
    datetime: z
      .string()
      .optional()
      .describe("RFC3339 datetime or range, e.g. '2024-06-01/2024-09-30'."),
    maxCloudCover: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe(
        "Keep only scenes at or below this cloud cover percentage (optical collections)."
      ),
  };

  const searchStac = tool({
    name: "search_stac",
    description:
      "Search the Microsoft Planetary Computer STAC catalog for earth-observation items in a collection (e.g. 'sentinel-2-l2a', 'landsat-c2-l2', 'naip', 'cop-dem-glo-30'). Defaults the bounding box to the current map view and sorts newest-first unless sortBy says otherwise (oldest, least-cloudy). Returns matching items (id, datetime, cloud cover, bbox).",
    inputSchema: z.object({
      ...stacSearchFields,
      limit: z.number().optional().describe("Max items (default 10)."),
      sortBy: z
        .enum(["newest", "oldest", "least-cloudy"])
        .optional()
        .describe("Result order (default newest)."),
    }),
    callback: async (input) => {
      // The plugin's search client sends a GET /search: the Planetary Computer
      // API has rejected the CORS preflight a JSON POST needs, which made this
      // tool fail with "Failed to fetch" in the browser and the desktop webview.
      const { searchPlanetaryComputerItems } = await import(
        "@geolibre/plugins"
      );
      const items = await searchPlanetaryComputerItems({
        collection: input.collection,
        bbox:
          (input.bbox as [number, number, number, number] | undefined) ??
          viewBbox() ??
          undefined,
        datetime: input.datetime,
        maxCloudCover: input.maxCloudCover,
        limit: input.limit ?? 10,
        sortBy: input.sortBy,
      });
      return json({
        count: items.length,
        items: items.map((item) => ({
          id: item.id,
          datetime: item.properties.datetime,
          cloudCover: item.properties["eo:cloud_cover"] ?? null,
          bbox: item.bbox,
        })),
      });
    },
  });

  const addStacLayer = tool({
    name: "add_stac_layer",
    description:
      "Add Planetary Computer imagery as a raster layer (tiles are signed server-side, so no credentials are needed). Give a collection and optionally a specific itemId from search_stac; otherwise the newest item over the current view is used. Set mosaic=true to composite every item matching datetime/maxCloudCover into one seamless layer instead of a single scene. Renders with the collection's default preset unless `preset` names another (sentinel-2-l2a: true-color, false-color, ndvi, ndwi, nbr, ndbi, swir; landsat-c2-l2: true-color, false-color, ndvi, ndwi, nbr, thermal; naip: rgb, cir, ndvi; cop-dem-glo-30/90: elevation, hillshade). The layer is listed in the Planetary Computer panel, where it can be restyled.",
    inputSchema: z.object({
      ...stacSearchFields,
      itemId: z
        .string()
        .optional()
        .describe(
          "A specific item id; otherwise the latest over the view is used."
        ),
      mosaic: z
        .boolean()
        .optional()
        .describe(
          "Composite all matching items into one layer instead of adding one item."
        ),
      preset: z
        .string()
        .optional()
        .describe("Render preset name, e.g. 'ndvi'."),
      name: z.string().optional(),
    }),
    callback: async (input) => {
      const { addPlanetaryComputerItemLayer, addPlanetaryComputerMosaicLayer } =
        await import("@geolibre/plugins");
      const appApi = deps.getAppApi?.();
      if (!appApi) throw new Error("The map is not ready yet.");
      const bbox =
        (input.bbox as [number, number, number, number] | undefined) ??
        viewBbox() ??
        undefined;
      const style = { presetName: input.preset, name: input.name };

      if (input.mosaic && input.itemId) {
        throw new Error("Pass either itemId or mosaic=true, not both.");
      }
      if (input.mosaic) {
        const result = await addPlanetaryComputerMosaicLayer(appApi, {
          ...style,
          collection: input.collection,
          // An explicit bbox bounds the layer. The view is not used here: a
          // mosaic is meant to be panned, so it is not clipped to where the
          // map happened to be.
          bbox: input.bbox as [number, number, number, number] | undefined,
          datetime: input.datetime,
          maxCloudCover: input.maxCloudCover,
          sortBy: input.maxCloudCover !== undefined ? "least-cloudy" : "newest",
        });
        return json({ addedLayerId: result.layerId, mosaic: true });
      }

      let item;
      if (!input.itemId) {
        const { searchPlanetaryComputerItems } = await import(
          "@geolibre/plugins"
        );
        const items = await searchPlanetaryComputerItems({
          collection: input.collection,
          bbox,
          datetime: input.datetime,
          maxCloudCover: input.maxCloudCover,
          limit: 1,
        });
        if (!items.length) {
          throw new Error(
            `No ${input.collection} items found for the given area/time.`
          );
        }
        item = items[0];
      }
      const result = await addPlanetaryComputerItemLayer(appApi, {
        ...style,
        collection: input.collection,
        itemId: input.itemId,
        item,
      });
      if (result.bounds) deps.getMapController()?.fitBounds(result.bounds);
      return json({
        addedLayerId: result.layerId,
        itemId: result.item?.id ?? null,
        datetime: result.item?.properties.datetime ?? null,
      });
    },
  });

  const captureMapView = tool({
    name: "capture_map_view",
    description:
      "Capture a screenshot of the current rendered map canvas along with structured cartographic QA diagnostics (basemap contrast, clipped/off-screen extents, label crowding, non-geographic CRS misalignment, and layer occlusion) so you can inspect and fix visual issues.",
    inputSchema: z.object({
      maxWidth: z
        .number()
        .int()
        .min(128)
        .max(2048)
        .optional()
        .describe("Maximum screenshot width in pixels (default 1024)."),
      includeImage: z
        .boolean()
        .optional()
        .describe(
          "Include a base64 PNG data URL in addition to structured QA diagnostics (default false to keep context compact)."
        ),
    }),
    callback: async (input) => {
      const state = useAppStore.getState();
      const captured = captureMapViewWithDiagnostics({
        controller: deps.getMapController(),
        layers: state.layers,
        basemapStyleUrl: state.basemapStyleUrl,
        maxWidth: input.maxWidth,
        includeImage: input.includeImage,
      });
      return json(captured as unknown as JSONValue);
    },
  });

  const verifyLayerSanity = tool({
    name: "verify_layer_sanity",
    description:
      "Run Plan-Execute-Verify sanity checks on a vector layer (CRS validity, feature count, null geometries, non-finite coordinates, mixed geometry types, spatial extent, and high-null attribute fields).",
    inputSchema: z.object({
      layerId: z.string().describe("Id of the layer to inspect."),
      nullThreshold: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe(
          "Null-rate fraction above which fields are flagged (default 0.5)."
        ),
    }),
    callback: async (input) => {
      const layer = useAppStore
        .getState()
        .layers.find((l) => l.id === input.layerId);
      if (!layer) throw new Error(`Layer "${input.layerId}" was not found.`);
      const report = inspectLayerSanity(layer, {
        nullThreshold: input.nullThreshold,
      });
      return json(report as unknown as JSONValue);
    },
  });

  const exportWorkflowNotebook = tool({
    name: "export_workflow_notebook",
    description:
      "Generate a reproducible Jupyter Notebook (.ipynb v4.5) document from an existing Model Builder model with Python step invocations and verification guidance.",
    inputSchema: z.object({
      modelId: z.string().describe("Id of a saved Model Builder model."),
    }),
    callback: async (input) => {
      const state = useAppStore.getState();
      const model = state.models.find((m) => m.id === input.modelId);
      if (!model) throw new Error(`Model "${input.modelId}" was not found.`);
      // Collect only layers actually referenced by the selected model's steps.
      const referencedIds = new Set<string>();
      const collectRefs = (val: unknown) => {
        if (typeof val === "string") {
          referencedIds.add(val);
        } else if (Array.isArray(val)) {
          for (const item of val) collectRefs(item);
        } else if (val && typeof val === "object") {
          for (const v of Object.values(val as Record<string, unknown>))
            collectRefs(v);
        }
      };
      for (const step of model.steps) {
        collectRefs(step.parameters);
      }
      const inputLayerNames: Record<string, string> = {};
      for (const layer of state.layers) {
        if (referencedIds.has(layer.id)) {
          inputLayerNames[layer.id] = layer.name;
        }
      }
      const notebook = generateWorkflowNotebook(model, { inputLayerNames });
      return json({
        modelId: model.id,
        modelName: model.name,
        cellCount: notebook.cells.length,
        notebook: notebook as unknown as JSONValue,
      });
    },
  });

  return [
    listLayers,
    captureMapView,
    verifyLayerSanity,
    exportWorkflowNotebook,
    runSql,
    addLayerFromUrl,
    addTileLayer,
    listAlgorithms,
    runAlgorithm,
    listWhiteboxTools,
    runWhiteboxTool,
    listModelAlgorithms,
    createModelBuilderModel,
    searchStac,
    addStacLayer,
    webSearchTool,
    removeLayer,
    setLayerVisibility,
    setLayerOpacity,
    setBasemap,
    zoomTo,
    setView,
    applySymbology,
    runMaplibreJs,
    runPython,
  ] as Tool[];
}
