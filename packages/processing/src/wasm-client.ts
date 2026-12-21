import { fileOutputTargetExtension } from "./output-format";
export { fileOutputTargetExtension, outputTextFormatHint } from "./output-format";
// Run the OSS geospatial tools entirely in the browser via WebAssembly - a
// drop-in alternative to the Python sidecar. `geolibre-wasm/tools` is a superset
// of `whitebox-wasm/tools`: the same `wbtools_oss` engine (compiled to a WASI
// binary) plus GeoLibre-authored tools, run through an in-memory WASI
// filesystem, so no server, no Python, and no native install is required. Same
// algorithms and outputs as the sidecar; bounded by WASM's ~4 GiB memory and
// single-threaded execution (use the sidecar for very large data).
import type { FeatureCollection } from "geojson";
import { convertGeoTiffToCog } from "./cog-convert";
import type { RasterData } from "./raster-client";
import {
  crsTransform,
  epsgDefinition,
  geojsonEpsg,
  rasterCrsDefinition,
  rasterEpsg,
} from "./raster-geo";
import {
  identifierWords,
  isMultipleWhiteboxDatasetParameter,
  normalizeVectorOutputFormat,
} from "./sidecar-client";
import { runWasmToolInBackground } from "./wasm-tool-runner";
import {
  MAX_WASM_BINARY_INPUT_BYTES,
  WasmInputTooLargeError,
  readBoundedResponseBytes,
  validateWasmBinaryInput,
  wasmByteLimitForKind,
} from "./wasm-input-limits";
import type {
  RunWhiteboxToolRequest,
  VectorOutputFormat,
  WhiteboxJob,
  WhiteboxTool,
  WhiteboxToolParameter,
} from "./sidecar-client";

/**
 * File extension the WASM tool writes for each CRS-preserving vector output
 * format. Selecting one of these (instead of the default GeoJSON) keeps the
 * tool's target-CRS coordinates, which the GeoJSON writer would otherwise
 * reproject back to WGS84 for RFC 7946 compliance.
 */
const VECTOR_OUTPUT_EXTENSION: Record<Exclude<VectorOutputFormat, "geojson">, string> = {
  geoparquet: "parquet",
  flatgeobuf: "fgb",
  shapefile: "shp",
};

/**
 * Bundle a Shapefile the WASM tool wrote (`.shp` plus its `.shx`/`.dbf`/`.prj`/
 * `.cpg` sidecars) into a single zip, since a Shapefile is inherently multi-file.
 * Returns `null` when any of the core members (`.shp`/`.shx`/`.dbf`) is missing:
 * most GIS clients reject a Shapefile that lacks them, so an incomplete bundle
 * is treated like a failed/partial write rather than shipped as a valid output.
 *
 * @param shpFile - The `.shp` filename in the WASM output map.
 * @param files - Every file the tool wrote, keyed by name.
 * @returns The zip bytes, or `null` if the core `.shp`/`.shx`/`.dbf` are incomplete.
 */
async function zipShapefileSidecars(
  shpFile: string,
  files: Record<string, Uint8Array>,
): Promise<Uint8Array | null> {
  const base = shpFile.replace(/\.shp$/i, "");
  const required = ["shp", "shx", "dbf"] as const;
  const members: Record<string, Uint8Array> = {};
  for (const ext of [...required, "prj", "cpg"]) {
    const member = files[`${base}.${ext}`];
    if (member) members[`${base}.${ext}`] = member;
  }
  if (required.some((ext) => !members[`${base}.${ext}`])) return null;
  const { zipSync } = await import("fflate");
  return zipSync(members);
}

interface ToolRunResult {
  exitCode: number;
  stdout: string[];
  files: Record<string, Uint8Array>;
}

/** One tool's manifest as emitted by `geolibre manifests` (geolibre-wasm). */
export interface ToolManifest {
  id: string;
  display_name?: string;
  summary?: string;
  category?: string;
  license_tier?: string;
  /** "geolibre" for GeoLibre-authored tools, "whitebox" otherwise. */
  source?: string;
  /**
   * Per-parameter default values, keyed by parameter name. Dataset entries are
   * illustrative example paths rather than real defaults — see
   * {@link manifestScalarDefaults}.
   */
  defaults?: Record<string, unknown>;
  params?: Array<{
    name: string;
    description?: string;
    required?: boolean;
    io_role?: string;
    data_kind?: string;
    schema?: {
      kind?: string;
      options?: Array<{ value?: unknown }>;
      [key: string]: unknown;
    };
  }>;
}

interface ToolsModule {
  listTools: () => Promise<string[]>;
  listManifests: () => Promise<ToolManifest[]>;
  runTool: (
    tool: string,
    opts: { args?: string[]; input?: Record<string, Uint8Array> },
  ) => Promise<ToolRunResult>;
}

let toolsModulePromise: Promise<ToolsModule> | null = null;

function loadToolsModule(): Promise<ToolsModule> {
  // Lazy import: the ~5 MB (gzipped) WASI runtime only downloads on first use.
  // Reset the memoized promise on failure (e.g. a transient network error) so
  // the next call retries instead of being stuck with a permanently rejected
  // promise for the rest of the session.
  toolsModulePromise ??= (import("geolibre-wasm/tools") as unknown as Promise<ToolsModule>).catch(
    (error) => {
      toolsModulePromise = null;
      throw error;
    },
  );
  return toolsModulePromise;
}

/** Whether the in-browser WASM tool runner can be loaded in this build. */
export async function whiteboxWasmAvailable(): Promise<boolean> {
  try {
    await loadToolsModule();
    return true;
  } catch {
    return false;
  }
}

/** List every tool id available in the WASM runner (733 of them). */
export async function listWhiteboxWasmTools(): Promise<string[]> {
  const { listTools } = await loadToolsModule();
  return listTools();
}

/**
 * A manifest's `defaults` map, restricted to the parameters it is safe to
 * prefill: **optional** scalars, bools and enums.
 *
 * The map doubles as the tool's *example* invocation, so it also carries values
 * for parameters that have no real default. `points_along_lines` declares
 * `input: "lines.shp"` and `spacing: 50` next to `include_end: true`, yet the
 * first two are required and the catalog snapshot leaves their `default` null.
 * Prefilling them would put a path that does not exist on the user's machine
 * into the input field and an arbitrary 50 into a required distance. So dataset
 * parameters (`io_role` input/output) and required parameters are both dropped,
 * leaving the 1028 genuinely-defaulted optional parameters.
 *
 * Dropping the whole map (what the dialog did before) is what surfaced as
 * GeoLibre#1458: `include_end` documents "default true" but rendered as an
 * unchecked box, so `--include_end=false` was sent and each line lost its
 * endpoint. The Whitebox catalog snapshot already carries the same defaults for
 * the tools it lists, so this only closes the gap for local (WASM) mode.
 *
 * @param manifest - The tool manifest.
 * @returns Default values keyed by parameter name; dataset and required params omitted.
 */
export function manifestScalarDefaults(manifest: ToolManifest): Record<string, unknown> {
  const defaults = manifest.defaults;
  if (!defaults) return {};
  const scalars: Record<string, unknown> = {};
  for (const param of manifest.params ?? []) {
    if (param.io_role || param.required) continue;
    const value = defaults[param.name];
    if (value !== undefined) scalars[param.name] = value;
  }
  return scalars;
}

/**
 * Map one WASM tool manifest to the {@link WhiteboxTool} shape the Processing
 * toolbox renders. Each manifest param already carries `io_role`/`data_kind`/
 * `schema`, which the dialog's `parameterKind` reads directly; we additionally
 * flatten an enum schema's choices to `options` so the param renders as a
 * dropdown, and lift the manifest's scalar defaults onto each param so the
 * dialog opens with the values the tool documents ({@link manifestScalarDefaults}).
 * `source` is preserved only for GeoLibre-authored tools, matching how the
 * Whitebox catalog snapshot leaves Whitebox tools' `source` unset.
 */
function manifestToWhiteboxTool(manifest: ToolManifest): WhiteboxTool {
  const defaults = manifestScalarDefaults(manifest);
  return {
    id: manifest.id,
    display_name: manifest.display_name,
    summary: manifest.summary,
    category: manifest.category,
    license_tier: manifest.license_tier,
    source: manifest.source?.toLowerCase() === "geolibre" ? "geolibre" : undefined,
    params: (manifest.params ?? []).map((param) => {
      const mapped: WhiteboxToolParameter = {
        name: param.name,
        description: param.description,
        required: param.required,
        io_role: param.io_role,
        data_kind: param.data_kind,
        schema: param.schema,
      };
      if (param.name in defaults) mapped.default = defaults[param.name];
      if (param.schema?.kind === "enum" && Array.isArray(param.schema.options)) {
        // Coerce to strings (not filter to strings): an enum with numeric or
        // boolean values would otherwise drop to an empty list and render as a
        // plain text input instead of a dropdown.
        mapped.options = param.schema.options
          .map((option) => option?.value)
          .filter((value) => value != null)
          .map(String);
      }
      return mapped;
    }),
  };
}

/**
 * Every WASM tool manifest mapped to {@link WhiteboxTool}. In local (WASM) mode
 * the binary is the source of truth for parameter names and shapes, which can
 * diverge from the Python sidecar's catalog for the same tool id (e.g.
 * `reproject_vector` takes `epsg`, not the catalog's `dst_epsg`). Use
 * {@link mergeWasmToolManifests} to reconcile these against the catalog.
 */
export async function listWasmToolManifests(): Promise<WhiteboxTool[]> {
  const manifests = (await fetchPrebuiltToolManifests()) ?? (await listRunnerManifests());
  return manifests.map(manifestToWhiteboxTool);
}

/** Ask the WASM runner itself; downloads and compiles the ~24 MB runner. */
async function listRunnerManifests(): Promise<ToolManifest[]> {
  const { listManifests } = await loadToolsModule();
  return listManifests();
}

/**
 * File the build writes the runner's manifests to, next to index.html
 * (`vite-plugins/wasm-tool-manifests.ts`).
 */
export const PREBUILT_TOOL_MANIFESTS_FILE = "whitebox-wasm-manifests.json";

/** The installed geolibre-wasm version, injected by vite.config.ts. */
declare const __GEOLIBRE_WASM_VERSION__: string | undefined;
let prebuiltManifestsPromise: Promise<ToolManifest[] | null> | null = null;

/**
 * Load the build-time copy of the WASM runner's tool manifests.
 *
 * Listing them from the runner means downloading and compiling the whole
 * `geolibre-cli.wasm` first, which held the Processing dialog's tool list on
 * "Loading…" for ~30 s on a slow link (issue #3472). The build writes the same
 * manifests to {@link PREBUILT_TOOL_MANIFESTS_FILE}, so the list shows as soon
 * as that small file arrives and the runner downloads only when a tool runs.
 *
 * @param baseUrl Document base to resolve the file against (defaults to
 *   `document.baseURI`; none outside a browser).
 * @param fetchImpl The fetch implementation (injectable for tests).
 * @returns The manifests, or null when the file is absent or malformed (an SPA
 *   fallback answers a missing file with index.html), so the caller can ask the
 *   runner instead.
 */
export function fetchPrebuiltToolManifests(
  baseUrl: string | undefined = typeof document !== "undefined" ? document.baseURI : undefined,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<ToolManifest[] | null> {
  prebuiltManifestsPromise ??= (async () => {
    if (!baseUrl) return null;
    try {
      const url = new URL(PREBUILT_TOOL_MANIFESTS_FILE, baseUrl);
      // The file name is not content-hashed; key it by the runner version so a
      // deploy that bumps geolibre-wasm cannot be answered from a stale cache.
      if (typeof __GEOLIBRE_WASM_VERSION__ === "string") {
        url.searchParams.set("v", __GEOLIBRE_WASM_VERSION__);
      }
      const response = await fetchImpl(url.href, {
        headers: { accept: "application/json" },
      });
      if (!response.ok) return null;
      const data: unknown = await response.json();
      if (!Array.isArray(data) || data.length === 0) return null;
      // Shape-check what the conversion relies on, so a malformed file falls
      // back to the runner instead of throwing in manifestToWhiteboxTool.
      const usable = (item: ToolManifest | null) =>
        typeof item?.id === "string" &&
        (item.params == null || Array.isArray(item.params)) &&
        (item.source == null || typeof item.source === "string");
      if (!data.every((item) => usable(item as ToolManifest | null))) return null;
      return data as ToolManifest[];
    } catch {
      return null;
    }
  })().then((result) => {
    // Retry on a later call after a miss (a transient network error).
    if (!result) prebuiltManifestsPromise = null;
    return result;
  });
  return prebuiltManifestsPromise;
}

/** Forget the memoized prebuilt manifests (tests only). */
export function resetPrebuiltToolManifestsCache(): void {
  prebuiltManifestsPromise = null;
}

/**
 * Reconcile the Whitebox catalog snapshot with the WASM binary's own manifests
 * for local (WASM) mode. The catalog supplies the tool list, display names, and
 * categories; the WASM manifest is authoritative for each tool's parameters,
 * because the binary can expose a different parameter set than the Python
 * sidecar (e.g. `reproject_vector` validates `epsg`, whereas the catalog names
 * the parameter `dst_epsg`, causing a "parameter 'epsg' is required" failure).
 *
 * Every catalog tool that the WASM binary also implements keeps its catalog
 * metadata but takes the manifest's parameters; the GeoLibre-authored tools that
 * never appear in the catalog are appended. A manifest that declares *no*
 * parameters at all is treated as missing metadata rather than as a
 * parameterless tool — see {@link mergeWasmToolManifests}.
 *
 * @param catalogTools - Tools from the Whitebox catalog snapshot.
 * @param wasmTools - Every WASM tool manifest ({@link listWasmToolManifests}).
 * @returns Catalog tools with WASM parameters, plus WASM-only GeoLibre tools.
 */
/** Scalar catalog kinds trusted to correct a mislabeled WASM manifest param. */
const CATALOG_SCALAR_KINDS = new Set(["string", "int", "double"]);

/**
 * Whether the catalog's kind should override the WASM manifest's for a param
 * they both declare (matched by name). The WASM binary's manifest occasionally
 * mislabels a free-form scalar parameter: `extract_by_attribute`'s `statement`
 * expression is typed `bool` (rendering a checkbox) and `field_calculator`'s
 * `expression` is typed as a vector input (rendering a second layer picker),
 * so neither exposes a text field to type the expression (GeoLibre#1073). When
 * the Python sidecar's catalog types the same-named param as a plain scalar
 * (string/int/double) but the WASM manifest makes it a `bool` (any name) or a
 * dataset **input** whose *name* marks it as a free-text expression, we trust
 * the catalog so the dialog renders (and the runner serializes) a text input.
 *
 * The scope is deliberately tight:
 * - A `bool` mislabel is always safe to correct (no dataset is involved), which
 *   covers `extract_by_attribute.statement`.
 * - A dataset **input** is only downgraded when its name is `expression`/
 *   `statement` (mirroring the upstream wbcore `looks_like_expression` fix),
 *   which covers `field_calculator.expression` without downgrading a genuine
 *   raster/vector/lidar input that the catalog merely mistyped as a scalar.
 * - Outputs are never touched: diverting a real dataset output into the
 *   plain-arg path would break its run.
 *
 * Enums/dropdowns and already-matching kinds are left untouched.
 *
 * @param param - The WASM manifest param (its name gates the input case).
 * @param wasmKind - The kind derived from the WASM manifest param.
 * @param catalogKind - The kind the catalog declares for the same-named param.
 * @returns `true` when the catalog kind should replace the WASM kind.
 */
function shouldPreferCatalogKind(
  param: WhiteboxToolParameter,
  wasmKind: string,
  catalogKind: string | undefined,
): boolean {
  if (!catalogKind || catalogKind === wasmKind) return false;
  if (!CATALOG_SCALAR_KINDS.has(catalogKind)) return false;
  if (wasmKind === "bool") return true;
  return wasmKind.endsWith("_in") && /\b(expression|statement)\b/i.test(param.name);
}

/** Typed dataset output kinds the catalog may supply for a generic WASM output. */
const CATALOG_DATASET_OUTPUT_KINDS = new Set(["raster_out", "vector_out", "lidar_out"]);
/**
 * Name words marking an output that names several files rather than one
 * dataset. `dir` is deliberately absent: hydrology tools use it for flow
 * *direction* (`flow_dir_output_path` is one raster), matching
 * `FOLDER_NAME_WORDS` in the desktop app's `whitebox-param-kind.ts`.
 */
const MULTI_FILE_OUTPUT_WORDS = new Set([
  "prefix",
  "folder",
  "folders",
  "directory",
  "directories",
]);

/**
 * Whether the catalog's typed dataset kind should replace a generic WASM
 * `file_out` for an output they both declare.
 *
 * geolibre-wasm's manifests describe many single-dataset outputs only as
 * `data_kind: "file"` (`slope`, `wetness_index`, the edge-detection filters and
 * many more), while the catalog snapshot types the same-named param as
 * `raster_out`/`vector_out`/`lidar_out`. Left generic, the runner writes the
 * result to an opaque `.dat` file and hands back raw bytes, so the Processing
 * dialog offers a download instead of adding a layer, and Model Builder drops
 * the tool from its palette entirely because it has no typed output port.
 *
 * Two shapes stay generic because the output is not one dataset:
 * - a prefix/directory output (`output_prefix`, `output_directory`) that the
 *   tool expands into several files;
 * - a tool whose return type is a list (`principal_component_analysis`), whose
 *   single `output` is a report with the component rasters written beside it.
 *
 * @param param - The WASM manifest param.
 * @param wasmKind - The kind derived from the WASM manifest param.
 * @param catalogKind - The kind the catalog declares for the same-named param.
 * @param returnType - The tool's declared return type, if any.
 * @returns `true` when the catalog kind should replace the WASM kind.
 */
function shouldTypeGenericOutput(
  param: WhiteboxToolParameter,
  wasmKind: string,
  catalogKind: string | undefined,
  returnType: string | undefined,
): boolean {
  if (wasmKind !== "file_out" || !catalogKind) return false;
  if (!CATALOG_DATASET_OUTPUT_KINDS.has(catalogKind)) return false;
  if (/^\s*list\[/i.test(returnType ?? "")) return false;
  return !identifierWords(param.name ?? "").some((word) => MULTI_FILE_OUTPUT_WORDS.has(word));
}

/**
 * Reconcile one tool's WASM manifest params against the catalog's. The WASM
 * params win (names and set), but a same-named catalog param corrects a WASM
 * kind that mislabels a scalar as a dataset/bool (see {@link shouldPreferCatalogKind})
 * or leaves a single-dataset output as a generic file (see
 * {@link shouldTypeGenericOutput}).
 *
 * A manifest that declares **no** params is a metadata gap, not a parameterless
 * tool, so the catalog's params are kept instead. geolibre-wasm ships 138 such
 * manifests (`d8_pointer`, `fill_depressions`, `aspect`, `basins`, every
 * Hydrology → Flow Routing tool, …) whose `params` array is empty while the
 * binary still validates and requires them — running one with no arguments
 * fails with `validation error: missing required parameter '…'` for all 138.
 * Trusting the empty set rendered "This tool has no parameters." in the
 * Processing dialog and left the tool impossible to run in local (WASM) mode.
 * The sidecar path already restores catalog params the same way
 * (`mergeCatalogParameterFallbacks` in ProcessingDialog), which is why the bug
 * only ever showed with "Run locally (WASM)" on.
 */
function reconcileToolParams(
  catalogParams: WhiteboxToolParameter[] | undefined,
  wasmParams: WhiteboxToolParameter[] | undefined,
  returnType?: string,
): WhiteboxToolParameter[] {
  if (!wasmParams?.length) return catalogParams ?? [];
  const catalogByName = new Map((catalogParams ?? []).map((param) => [param.name, param] as const));
  return wasmParams.map((param) => {
    const catalogParam = catalogByName.get(param.name);
    if (!catalogParam) return param;
    const wasmKind = paramKind(param);
    const catalogKind = paramKind(catalogParam);
    // A WASM manifest with no `defaults` entry for this param falls back to the
    // catalog's documented default, so local (WASM) mode opens the tool with the
    // same values the sidecar would (GeoLibre#1458). Dataset params are skipped:
    // the catalog leaves their default `null`, and a path default would be
    // meaningless on the user's machine anyway.
    const isDataset = wasmKind.endsWith("_in") || wasmKind.endsWith("_out");
    const merged =
      !isDataset && param.default === undefined && catalogParam.default != null
        ? { ...param, default: catalogParam.default }
        : param;
    if (
      shouldPreferCatalogKind(param, wasmKind, catalogKind) ||
      shouldTypeGenericOutput(param, wasmKind, catalogKind, returnType)
    ) {
      return { ...merged, kind: catalogKind as WhiteboxToolParameter["kind"] };
    }
    return merged;
  });
}

export function mergeWasmToolManifests(
  catalogTools: WhiteboxTool[],
  wasmTools: WhiteboxTool[],
): WhiteboxTool[] {
  const wasmById = new Map(wasmTools.map((tool) => [tool.id, tool] as const));
  const merged = catalogTools.map((tool) => {
    const wasm = wasmById.get(tool.id);
    if (!wasm) return tool;
    // Consume the match so a WASM-only-appended tool (below) can never duplicate
    // a catalog tool's id.
    wasmById.delete(tool.id);
    // The WASM binary is authoritative for the parameters it declares, and for
    // the tool's provenance; keep only the catalog's display metadata (name,
    // category, …). A manifest that declares no params at all keeps the
    // catalog's instead — see {@link reconcileToolParams}. Preserving `source`
    // matters so a GeoLibre-authored tool that also has a catalog stub keeps its
    // "geolibre" marker for the source filter. A same-named catalog param still
    // corrects a WASM kind that mislabels a scalar expression as a dataset/bool
    // (GeoLibre#1073).
    return {
      ...tool,
      params: reconcileToolParams(tool.params, wasm.params, wasm.return_type ?? tool.return_type),
      source: wasm.source ?? tool.source,
    };
  });
  // Everything runnable the WASM binary ships that the catalog snapshot does not
  // list, whatever its provenance. This used to be filtered to
  // `source === "geolibre"` on the assumption that only GeoLibre-authored tools
  // were missing from the catalog, but the WASM also carries Whitebox-sourced
  // tools the Whitebox Next Gen snapshot has never listed (buffer_vector, the
  // variogram/cokriging tools, greater_than_or_equal_to,
  // less_than_or_equal_to). Those are runnable — the WASM runner executes them —
  // yet the filter dropped them, so the dialog listed fewer tools than the
  // binary actually provides. Locked pro-tier tools stay hidden with the other
  // locked catalog entries.
  const wasmOnly = [...wasmById.values()].filter((tool) => !tool.locked);
  return [...merged, ...wasmOnly];
}

function datasetParameterKind(dataKind: string, suffix: "in" | "out"): string {
  return ["raster", "vector", "lidar", "file"].includes(dataKind)
    ? `${dataKind}_${suffix}`
    : `file_${suffix}`;
}

// Mirror ProcessingDialog's parameterKind: prefer an explicit `kind`, otherwise
// resolve it from the parameter schema (`schema.dataset.kind` + `io_role`).
// Without the schema branch, tools that express their kind only through the
// schema would have their raster/vector/lidar inputs misrouted as scalars.
function paramKind(p: WhiteboxToolParameter): string {
  if (p.kind) return String(p.kind).toLowerCase();
  const schema =
    p.schema && typeof p.schema === "object" ? (p.schema as Record<string, unknown>) : {};
  const dataset =
    schema.dataset && typeof schema.dataset === "object"
      ? (schema.dataset as Record<string, unknown>)
      : {};
  const dataKind = String(
    p.data_kind ?? schema.data_kind ?? dataset.kind ?? p.type ?? "",
  ).toLowerCase();
  const role = String(p.io_role ?? schema.kind ?? "").toLowerCase();
  if (role === "input") return datasetParameterKind(dataKind, "in");
  if (role === "output") return datasetParameterKind(dataKind, "out");
  return dataKind;
}

/** A point cloud file extension the WASM runner reads and writes. */
export type LidarFileExtension = "las" | "laz" | "copc.laz";

/**
 * The extension the WASM runner asks a `lidar_out` tool to write. Whitebox
 * picks its LiDAR writer from the output extension, so a user-typed `.laz`
 * path gets LASzip-compressed output and `.copc.laz` a Cloud Optimized Point
 * Cloud; anything else (blank, `.las`, an unrecognized extension) keeps the
 * uncompressed `.las` default.
 *
 * @param requested - The user-chosen output path, if any.
 * @returns `copc.laz`, `laz` or `las`.
 */
export function lidarOutputTargetExtension(requested: unknown): LidarFileExtension {
  if (typeof requested !== "string") return "las";
  const path = requested.trim();
  if (/\.copc\.laz$/i.test(path)) return "copc.laz";
  return /\.laz$/i.test(path) ? "laz" : "las";
}

/**
 * The extension a LAS-family file's bytes call for. Whitebox picks its LiDAR
 * reader from the file extension alone, so LAZ or COPC bytes written as
 * `.las` are decoded as uncompressed records and yield garbage points. The
 * point data format byte (offset 104) has bit 7 set (bit 6 in old LASzip
 * files) when the records are compressed, and a COPC file's first VLR, right
 * after the header, has the user id `copc` and record id 1.
 *
 * @param bytes - The file bytes (only the header and first VLR are read).
 * @returns `copc.laz`, `laz` or `las`; `las` when the bytes are not LAS at all.
 */
export function lidarBytesExtension(bytes: Uint8Array): LidarFileExtension {
  if (!isLas(bytes) || bytes.length < 105) return "las";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The COPC info VLR: first after the header, user id "copc" (NUL-padded to
  // 16 bytes), record id 1.
  const userId = view.getUint16(94, true) + 2;
  if (
    bytes.length >= userId + 18 &&
    String.fromCharCode(...bytes.subarray(userId, userId + 16)).replace(/\0+$/, "") === "copc" &&
    view.getUint16(userId + 16, true) === 1
  ) {
    return "copc.laz";
  }
  return (bytes[104] & 0xc0) !== 0 ? "laz" : "las";
}

function isFeatureCollection(value: unknown): value is FeatureCollection {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "FeatureCollection",
  );
}

const WEB_MERCATOR_RADIUS = 6378137;
const MAX_WEB_MERCATOR_LATITUDE = 85.0511287798066;

export function projectGeographicBufferInput(geojson: FeatureCollection): FeatureCollection {
  const projectPosition = (position: number[]): number[] => {
    const longitude = position[0];
    const latitude = Math.max(
      -MAX_WEB_MERCATOR_LATITUDE,
      Math.min(MAX_WEB_MERCATOR_LATITUDE, position[1]),
    );
    const x = WEB_MERCATOR_RADIUS * ((longitude * Math.PI) / 180);
    const y = WEB_MERCATOR_RADIUS * Math.log(Math.tan(Math.PI / 4 + (latitude * Math.PI) / 360));
    return [x, y, ...position.slice(2)];
  };

  const projectCoordinates = (coordinates: unknown): unknown => {
    if (!Array.isArray(coordinates)) return coordinates;
    if (
      coordinates.length >= 2 &&
      typeof coordinates[0] === "number" &&
      typeof coordinates[1] === "number"
    ) {
      return projectPosition(coordinates as number[]);
    }
    return coordinates.map(projectCoordinates);
  };

  const projected = structuredClone(geojson) as FeatureCollection & {
    crs?: { type: "name"; properties: { name: string } };
  };
  const projectGeometry = (geometry: (typeof projected.features)[number]["geometry"]): void => {
    if (!geometry) return;
    if (geometry.type === "GeometryCollection") {
      for (const member of geometry.geometries) {
        projectGeometry(member);
      }
      return;
    }
    if ("coordinates" in geometry) {
      geometry.coordinates = projectCoordinates(geometry.coordinates) as never;
    }
  };
  for (const feature of projected.features) {
    projectGeometry(feature.geometry);
  }
  projected.crs = { type: "name", properties: { name: "EPSG:3857" } };
  return projected;
}

/**
 * Prepare a WGS84 map layer for Whitebox's planar buffer operation.
 *
 * `buffer_vector` treats both axes as Cartesian map units. Buffering RFC 7946
 * longitude/latitude directly therefore creates a circle in degrees which is
 * stretched into an oval when MapLibre displays it in Web Mercator. Projecting
 * the input to EPSG:3857 makes the tool operate in the same conformal plane as
 * the map. The GeoJSON writer sees the attached CRS and reprojects the result
 * back to WGS84 before GeoLibre imports it.
 *
 * The dialog stores the buffer distance in degrees, including values converted
 * from metres by its explicitly approximate geographic-distance control. Using
 * the equatorial metres-per-degree scale preserves the old buffer's horizontal
 * radius while making its vertical radius match.
 */
export function prepareGeographicBufferInput(
  geojson: FeatureCollection,
  distance: unknown,
): { geojson: FeatureCollection; distance: number } | null {
  const degrees = typeof distance === "number" ? distance : Number(distance);
  if (!Number.isFinite(degrees) || degrees <= 0) return null;

  return {
    geojson: projectGeographicBufferInput(geojson),
    distance: WEB_MERCATOR_RADIUS * ((degrees * Math.PI) / 180),
  };
}

/** Resolved CRS metadata read from a GeoTIFF input for aligning vector inputs. */
export interface RasterCrsInfo {
  epsg: number | null;
  definition: string;
}

/**
 * Check whether a FeatureCollection contains at least one coordinate and all of
 * its finite coordinates fall within WGS84 longitude/latitude bounds.
 */
function looksGeographicFeatureCollection(geojson: FeatureCollection): boolean {
  let hasCoordinate = false;
  let allGeographic = true;

  const inspectCoords = (coords: unknown): void => {
    if (!allGeographic || !Array.isArray(coords)) return;
    if (coords.length >= 2 && typeof coords[0] === "number" && typeof coords[1] === "number") {
      const [x, y] = coords as [number, number];
      if (Number.isFinite(x) && Number.isFinite(y)) {
        hasCoordinate = true;
        if (Math.abs(x) > 180 || Math.abs(y) > 90) {
          allGeographic = false;
        }
      }
      return;
    }
    for (const item of coords) inspectCoords(item);
  };

  const inspectGeometry = (geometry: FeatureCollection["features"][number]["geometry"]): void => {
    if (!allGeographic || !geometry) return;
    if (geometry.type === "GeometryCollection") {
      for (const member of geometry.geometries) inspectGeometry(member);
      return;
    }
    if ("coordinates" in geometry) inspectCoords(geometry.coordinates);
  };

  for (const feature of geojson.features) {
    inspectGeometry(feature.geometry);
    if (!allGeographic) return false;
  }
  return hasCoordinate;
}

/**
 * Clone a FeatureCollection and transform every coordinate `[x, y, ...rest]`,
 * preserving Z/M coordinates and dropping stale bounding boxes.
 */
function transformFeatureCollectionCoordinates(
  geojson: FeatureCollection,
  forward: (coord: [number, number]) => [number, number],
): FeatureCollection {
  const transformCoords = (coords: unknown): unknown => {
    if (!Array.isArray(coords)) return coords;
    if (coords.length >= 2 && typeof coords[0] === "number" && typeof coords[1] === "number") {
      const [x, y, ...rest] = coords as number[];
      const [nx, ny] = forward([x, y]);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        throw new Error(`Reprojection produced non-finite coordinate from [${x}, ${y}].`);
      }
      return [nx, ny, ...rest];
    }
    return coords.map(transformCoords);
  };

  const cloned = structuredClone(geojson) as FeatureCollection & {
    bbox?: unknown;
    crs?: { type: "name"; properties: { name: string } };
  };
  delete cloned.bbox;

  const transformGeometry = (geometry: FeatureCollection["features"][number]["geometry"]): void => {
    if (!geometry) return;
    delete (geometry as { bbox?: unknown }).bbox;
    if (geometry.type === "GeometryCollection") {
      for (const member of geometry.geometries) transformGeometry(member);
      return;
    }
    if ("coordinates" in geometry) {
      geometry.coordinates = transformCoords(geometry.coordinates) as never;
    }
  };

  for (const feature of cloned.features) {
    delete (feature as { bbox?: unknown }).bbox;
    transformGeometry(feature.geometry);
  }
  return cloned;
}

/**
 * Read the CRS (EPSG code and proj4 definition) from a GeoTIFF's header
 * GeoKeys, or return `null` when the TIFF carries no resolvable CRS.
 */
export async function readRasterCrsFromTiffBytes(
  bytes: Uint8Array,
  toolId: string,
): Promise<RasterCrsInfo | null> {
  try {
    const { fromArrayBuffer } = await import("geotiff");
    // Avoid copying when the view covers the whole ArrayBuffer; fall back to
    // `new Uint8Array(bytes).buffer` (not `bytes.slice().buffer`, which returns
    // a pooled view on Node Buffers) so subarrays stay bounded to the TIFF.
    const buffer =
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength &&
      bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer
        : new Uint8Array(bytes).buffer;
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const geoKeys = (image.getGeoKeys() as Record<string, unknown>) ?? {};
    if (!Object.keys(geoKeys).length) return null;
    const epsg = rasterEpsg({ geoKeys });
    const definition = await rasterCrsDefinition({ geoKeys } as RasterData, toolId);
    return { epsg, definition };
  } catch {
    return null;
  }
}

/**
 * Align a GeoJSON vector input to a raster input's CRS for Whitebox tools that
 * consume both a raster and a vector (e.g. `viewshed`,
 * `extract_raster_values_at_points`, `clip_raster_to_polygon`).
 *
 * Map layers in GeoLibre are always RFC 7946 WGS84 (`EPSG:4326`), whereas a
 * loaded DEM or raster retains its native CRS (often UTM or another projected
 * CRS). Whitebox evaluates vector coordinates directly in the raster's grid
 * coordinate system without reprojecting them, so unaligned WGS84 points fall
 * outside a projected raster's extent (GeoLibre#4235).
 *
 * When the GeoJSON's CRS differs from the raster's CRS, reprojects the
 * coordinates into the raster's CRS and tags the `crs` member when an EPSG code
 * is known (so `geolibre-wasm` reprojects any GeoJSON `vector_out` back to
 * WGS84 automatically). Leaves the input untouched when the CRSs already match,
 * when the GeoJSON has no `crs` member and its coordinates are already outside
 * WGS84 bounds, or when no transform is available.
 */
export async function alignVectorInputToRasterCrs(
  geojson: FeatureCollection,
  rasterCrs: RasterCrsInfo,
): Promise<FeatureCollection> {
  const hasExplicitCrs = (geojson as { crs?: unknown }).crs != null;
  let vectorEpsg: number;
  try {
    vectorEpsg = geojsonEpsg(geojson);
  } catch {
    return geojson;
  }
  if (rasterCrs.epsg != null && vectorEpsg === rasterCrs.epsg) return geojson;
  if (!hasExplicitCrs && rasterCrs.definition === "EPSG:4326") return geojson;
  if (!hasExplicitCrs && !looksGeographicFeatureCollection(geojson)) return geojson;

  let sourceDef: string;
  try {
    sourceDef = await epsgDefinition(vectorEpsg);
  } catch {
    return geojson;
  }
  if (sourceDef === rasterCrs.definition) return geojson;

  try {
    const forward = await crsTransform(sourceDef, rasterCrs.definition);
    const aligned = transformFeatureCollectionCoordinates(geojson, forward) as FeatureCollection & {
      crs?: { type: "name"; properties: { name: string } };
    };
    if (rasterCrs.epsg != null && rasterCrs.epsg !== 4326) {
      aligned.crs = { type: "name", properties: { name: `EPSG:${rasterCrs.epsg}` } };
    } else {
      delete aligned.crs;
    }
    return aligned;
  } catch {
    return geojson;
  }
}

/**
 * Whether bytes start with the TIFF signature: "II" (little-endian) or "MM"
 * (big-endian) followed by the version number in the byte order's own
 * endianness -- 42 (0x2a) for classic TIFF or 43 (0x2b) for BigTIFF (rasters
 * larger than 4 GiB). A cheap header-only sniff used to reject non-GeoTIFF
 * content (e.g. an HTML error or login page served with a 200) before handing
 * the bytes to the wasm reader.
 *
 * @param b - The candidate file bytes (only the first four are inspected).
 * @returns `true` if the bytes look like a TIFF/BigTIFF.
 */
export function isTiff(b: Uint8Array): boolean {
  if (b.length < 4) return false;
  const le = b[0] === 0x49 && b[1] === 0x49;
  const be = b[0] === 0x4d && b[1] === 0x4d;
  if (!le && !be) return false;
  const magic = le ? b[2] : b[3];
  return magic === 0x2a || magic === 0x2b;
}

/**
 * LAS/LAZ magic: every LAS, LAZ and COPC file begins with the signature "LASF".
 *
 * @param b - The candidate file bytes.
 * @returns `true` if the bytes start with the LAS signature.
 */
export function isLas(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x4c && b[1] === 0x41 && b[2] === 0x53 && b[3] === 0x46;
}

function describeBytes(b: Uint8Array): string {
  const head = String.fromCharCode(...b.slice(0, 14));
  if (/^\s*<(!doctype|html|\?xml)/i.test(head)) return "an HTML/XML page";
  return `bytes starting with [${Array.from(b.slice(0, 4))
    .map((n) => n.toString(16).padStart(2, "0"))
    .join(" ")}]`;
}

async function fetchBytes(
  source: unknown,
  maxBytes: number,
  inputName: string,
): Promise<Uint8Array | null> {
  if (typeof source !== "string" || source.length === 0) return null;
  try {
    const res = await fetch(source);
    if (!res.ok) return null;
    return await readBoundedResponseBytes(res, maxBytes, inputName);
  } catch (error) {
    if (error instanceof WasmInputTooLargeError) throw error;
    return null;
  }
}

function job(
  toolId: string,
  status: WhiteboxJob["status"],
  messages: string[],
  outputs: Record<string, unknown>,
  error: string | null,
): WhiteboxJob {
  const ts = new Date().toISOString();
  return {
    id: `wasm-${Date.now().toString(36)}`,
    status,
    tool_id: toolId,
    created_at: ts,
    updated_at: ts,
    messages,
    outputs,
    result: null,
    error,
  };
}

/**
 * Descriptive base name for an output file, e.g. `fill_depressions_output`
 * instead of a generic `output`. Keeps each tool's outputs distinct in the
 * in-memory `/work` filesystem (and in the path the tool echoes to stdout) so
 * running several tools does not reuse `/work/output.tif`.
 *
 * Combines the tool id with the output parameter name so the filename humanizes
 * to the same words as the imported layer (e.g. `<tool>_output` ->
 * "<Tool> Output"), keeping the panel path and the layer name consistent.
 *
 * @param toolId - The tool being run (already filesystem-safe snake_case).
 * @param paramName - The output parameter name.
 * @returns A sanitized base name without extension.
 */
export function outputBaseName(toolId: string, paramName: string): string {
  const safe = (text: string) => text.replace(/[^A-Za-z0-9_-]+/g, "_");
  return `${safe(toolId)}_${safe(paramName)}`;
}

/**
 * GeoLibre-authored subset extractors whose single result COG is written to a
 * plain-string `output` path (no typed `raster_out` param). Their produced file
 * is surfaced explicitly after the run; see the fallback in
 * {@link runWhiteboxToolWasm}.
 */
const SUBSET_OUTPUT_TOOL_IDS = new Set([
  "extract_cog_subset",
  "extract_wms_subset",
  "extract_xyz_tile_subset",
]);

/**
 * Ensure a browser-run Whitebox raster can be streamed by GeoLibre's raster
 * renderer. Whitebox tools may emit striped GeoTIFFs just like the Python
 * runtime. The browser converter does not expose full COG validation, and a
 * tiled GeoTIFF is not necessarily cloud optimized, so re-encode every declared
 * raster output instead of treating tile layout alone as proof of conformance.
 */
export async function ensureWhiteboxRasterCog(bytes: Uint8Array): Promise<Uint8Array> {
  return convertGeoTiffToCog(bytes);
}

/**
 * Run a Whitebox tool in the browser via WASM. Mirrors `runWhiteboxTool` but
 * executes locally and returns an already-completed {@link WhiteboxJob}. Output
 * values are inline: a `FeatureCollection` for `vector_out`, or a `Uint8Array`
 * (Cloud Optimized GeoTIFF) for `raster_out` - never a server path.
 */
export async function runWhiteboxToolWasm(request: RunWhiteboxToolRequest): Promise<WhiteboxJob> {
  const encoder = new TextEncoder();
  const input: Record<string, Uint8Array> = {};
  const args: string[] = [];
  const parameterOverrides: Record<string, unknown> = {};
  let geographicBufferInput: FeatureCollection | null = null;
  const rawInput = request.layer_inputs?.input;
  const geojson = (Array.isArray(rawInput) ? rawInput[0] : rawInput)?.geojson;
  if (request.tool_id === "buffer_vector" && geojson) {
    const prepared = prepareGeographicBufferInput(geojson, request.parameters.distance);
    if (prepared) {
      geographicBufferInput = prepared.geojson;
      parameterOverrides.distance = prepared.distance;
    }
  } else if (request.tool_id === "multiple_ring_buffer" && geojson) {
    geographicBufferInput = projectGeographicBufferInput(geojson);
  }
  // How each output file is turned into a job output: "geojson" is parsed into a
  // FeatureCollection (a map layer); "raster" is normalized to a COG before it
  // reaches the map; "bytes" is returned raw (a file_out blob or a
  // CRS-preserving vector file to download); "shapefile" is zipped with its
  // sidecars first.
  const outputs: {
    name: string;
    file: string;
    kind: "geojson" | "raster" | "bytes" | "shapefile";
  }[] = [];
  // Defensive: validate the requested format so a bad value (e.g. a stale
  // output path from switching sidecar/WASM modes) degrades to GeoJSON instead
  // of indexing VECTOR_OUTPUT_EXTENSION to `undefined` and writing a
  // `..._output.undefined` file the tool can't format. One format applies to
  // every `vector_out` param; no current tool exposes more than one.
  const vectorFormat: VectorOutputFormat = normalizeVectorOutputFormat(
    request.vector_output_format,
  );

  // Track GeoJSON vector inputs and the first raster input so we can align
  // WGS84 map layers to a projected raster's CRS regardless of parameter order
  // (GeoLibre#4235).
  const pendingVectorGeojsons: {
    file: string;
    geojson: FeatureCollection;
    isBufferInput: boolean;
  }[] = [];
  let firstRasterBytes: Uint8Array | null = null;

  for (const param of request.tool?.params ?? []) {
    const kind = paramKind(param);
    const name = param.name;

    if (kind === "vector_in") {
      const supplied = request.layer_inputs?.[name];
      let layerInputs = Array.isArray(supplied) ? supplied : supplied ? [supplied] : [];
      if (!layerInputs.length) {
        const provided = request.parameters[name];
        const paths =
          isMultipleWhiteboxDatasetParameter(param) && typeof provided === "string"
            ? provided
                .split(/[;,]/)
                .map((path) => path.trim())
                .filter(Boolean)
            : provided == null || provided === ""
              ? []
              : [String(provided)];
        layerInputs = await Promise.all(
          paths.map(async (path) => {
            const bytes = (await fetchBytes(path, MAX_WASM_BINARY_INPUT_BYTES, name)) ?? undefined;
            // A fetched URL is untyped: parse it as GeoJSON when it is one, and
            // fail fast on an unrecognised payload (e.g. an HTML error page)
            // rather than handing Whitebox an opaque `.dat`.
            let geojson: FeatureCollection | undefined;
            if (bytes) {
              try {
                const parsed = JSON.parse(new TextDecoder().decode(bytes));
                if (isFeatureCollection(parsed)) geojson = parsed;
              } catch {
                // not JSON; fall through to the extension check
              }
              if (!geojson && !/\.[A-Za-z0-9]+$/.test(path.split(/[?#]/)[0])) {
                throw new Error(`Input "${name}" at ${path} is not a readable vector file.`);
              }
            }
            return { name: path, kind, bytes, geojson };
          }),
        );
      }
      if (!layerInputs.length || layerInputs.some((item) => !item.geojson && !item.bytes)) {
        // An optional vector input the user left blank (no layer and no path)
        // is omitted, mirroring the raster/lidar/file branch below.
        if (!param.required && !layerInputs.length) continue;
        throw new Error(`Missing vector input for "${name}"`);
      }
      // A map layer is RFC 7946 WGS84, while Whitebox's buffer tools are
      // Cartesian. Run them in Web Mercator; the EPSG tag makes the GeoJSON
      // writer return WGS84.
      const files = layerInputs.map((item, index) => {
        const bufferGeojson = name === "input" ? geographicBufferInput : null;
        const isBufferInput = Boolean(bufferGeojson);
        const geojson = bufferGeojson ?? item.geojson;
        const extension = item.geojson
          ? "geojson"
          : (item.name.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase() ?? "dat");
        const file =
          layerInputs.length === 1 ? `${name}.${extension}` : `${name}_${index + 1}.${extension}`;
        if (geojson) {
          pendingVectorGeojsons.push({ file, geojson, isBufferInput });
        } else {
          input[file] = item.bytes!;
        }
        return `/work/${file}`;
      });
      args.push(`--${name}=${files.join(",")}`);
    } else if (kind === "raster_in" || kind === "lidar_in" || kind === "file_in") {
      // Prefer bytes the caller resolved (the dialog fetches the layer's data);
      // otherwise try to fetch the parameter as a URL.
      const provided = request.parameters[name];
      const hasValue = typeof provided === "string" ? provided.length > 0 : provided != null;
      const supplied = request.layer_inputs?.[name];
      const suppliedInputs = Array.isArray(supplied) ? supplied : supplied ? [supplied] : [];
      const paths =
        isMultipleWhiteboxDatasetParameter(param) && typeof provided === "string"
          ? provided
              .split(/[;,]/)
              .map((path) => path.trim())
              .filter(Boolean)
          : hasValue
            ? [provided]
            : [];
      const maxBytes = wasmByteLimitForKind(kind);
      const byteInputs = suppliedInputs.length
        ? suppliedInputs.map((item) => item.bytes ?? null)
        : await Promise.all(paths.map((path) => fetchBytes(path, maxBytes, name)));
      if (!byteInputs.length || byteInputs.some((bytes) => !bytes)) {
        // An optional data input the user left blank is simply omitted rather
        // than force-fetched: e.g. extract_cog_subset's `input` when a `url` is
        // supplied instead (the tool reads the COG by byte-range from that url).
        // Only a required input, or one with a value that could not be fetched,
        // is a hard error.
        if (!param.required && !hasValue && !suppliedInputs.length) continue;
        throw new Error(
          `Could not read input "${name}" in the browser. Its data is not fetchable here (only available via the sidecar); turn off "Run locally (WASM)" to use the sidecar.`,
        );
      }
      if (kind === "raster_in" && byteInputs.some((bytes) => !isTiff(bytes!))) {
        throw new Error(
          `Input "${name}" is not a readable GeoTIFF in the browser. Load the rasters as COG/GeoTIFF, or use the sidecar.`,
        );
      }
      if (kind === "lidar_in" && byteInputs.some((bytes) => !isLas(bytes!))) {
        throw new Error(
          `Input "${name}" is not a readable LAS/LAZ file in the browser. Load LAS/LAZ files, or use the sidecar.`,
        );
      }
      for (const bytes of byteInputs) {
        validateWasmBinaryInput(bytes!, kind, name);
      }
      if (kind === "raster_in" && firstRasterBytes === null && byteInputs[0]) {
        firstRasterBytes = byteInputs[0];
      }
      const files = byteInputs.map((bytes, index) => {
        // A LiDAR input is named for its own encoding: Whitebox reads by
        // extension, so LAZ/COPC bytes named `.las` decode as garbage.
        const ext =
          kind === "lidar_in" ? lidarBytesExtension(bytes!) : kind === "file_in" ? "dat" : "tif";
        const file = byteInputs.length === 1 ? `${name}.${ext}` : `${name}_${index + 1}.${ext}`;
        input[file] = bytes!;
        return `/work/${file}`;
      });
      args.push(`--${name}=${files.join(",")}`);
    } else if (kind === "vector_out") {
      const base = outputBaseName(request.tool_id, name);
      // GeoJSON is reprojected to WGS84 on write (a map layer); the other formats
      // keep the tool's target CRS and are returned as bytes to download.
      if (vectorFormat === "geojson") {
        const file = `${base}.geojson`;
        outputs.push({ name, file, kind: "geojson" });
        args.push(`--${name}=/work/${file}`);
      } else {
        const file = `${base}.${VECTOR_OUTPUT_EXTENSION[vectorFormat]}`;
        outputs.push({
          name,
          file,
          kind: vectorFormat === "shapefile" ? "shapefile" : "bytes",
        });
        args.push(`--${name}=/work/${file}`);
      }
    } else if (kind === "lidar_out") {
      // LiDAR outputs come back as raw LAS bytes (e.g. a classified copy of the
      // input); callers decide whether to load or parse them. The tool picks
      // its writer from the extension, so honour a user-typed `.laz` (LASzip
      // compressed) instead of always asking for uncompressed `.las`.
      const ext = lidarOutputTargetExtension(request.parameters[name]);
      const file = `${outputBaseName(request.tool_id, name)}.${ext}`;
      outputs.push({ name, file, kind: "bytes" });
      args.push(`--${name}=/work/${file}`);
    } else if (kind === "raster_out" || kind === "file_out") {
      // raster_out is always a GeoTIFF. file_out is an opaque output whose
      // format the tool infers from the output *extension* (e.g.
      // vector_summary_statistics rejects any output path that isn't ".csv").
      // Honor the extension of the user-chosen output path; fall back to CSV for
      // a tabular output, else an opaque ".dat". Hardcoding ".dat" here made
      // every such tool fail its own ".csv path" validation regardless of what
      // the user typed (see GeoLibre#1074).
      const ext =
        kind === "file_out" ? fileOutputTargetExtension(param, request.parameters[name]) : "tif";
      const file = `${outputBaseName(request.tool_id, name)}.${ext}`;
      outputs.push({
        name,
        file,
        kind: kind === "raster_out" ? "raster" : "bytes",
      });
      args.push(`--${name}=/work/${file}`);
    } else {
      const value = parameterOverrides[name] ?? request.parameters[name];
      if (value !== undefined && value !== null && value !== "") {
        args.push(`--${name}=${value}`);
      }
    }
  }

  const targetRasterCrs =
    pendingVectorGeojsons.length > 0 && firstRasterBytes
      ? await readRasterCrsFromTiffBytes(firstRasterBytes, request.tool_id)
      : null;
  let alignedToNonEpsgRaster = false;
  const skippedRasterCrsResolution =
    pendingVectorGeojsons.some((entry) => !entry.isBufferInput) &&
    firstRasterBytes !== null &&
    targetRasterCrs === null;

  for (const entry of pendingVectorGeojsons) {
    const staged =
      !entry.isBufferInput && targetRasterCrs
        ? await alignVectorInputToRasterCrs(entry.geojson, targetRasterCrs)
        : entry.geojson;
    if (
      staged !== entry.geojson &&
      targetRasterCrs !== null &&
      targetRasterCrs.epsg === null &&
      targetRasterCrs.definition !== "EPSG:4326"
    ) {
      alignedToNonEpsgRaster = true;
    }
    input[entry.file] = encoder.encode(JSON.stringify(staged));
  }

  // Off the main thread: the WASI runner is one synchronous call with no yield
  // points, so running it here would freeze the UI for the tool's whole
  // duration (~60s for the 290-polygon dissolve in GeoLibre#1977).
  const { exitCode, stdout, files } = await runWasmToolInBackground({
    tool: request.tool_id,
    args,
    input,
  });
  if (exitCode !== 0) {
    const messages = skippedRasterCrsResolution
      ? [
          ...stdout,
          "Note: could not resolve the input raster CRS in the browser, so vector inputs were not reprojected to match it.",
        ]
      : stdout;
    return job(
      request.tool_id,
      "failed",
      messages,
      {},
      messages.join("\n") || `Tool exited with code ${exitCode}`,
    );
  }

  const out: Record<string, unknown> = {};
  for (const entry of outputs) {
    if (entry.kind === "shapefile") {
      const zipped = await zipShapefileSidecars(entry.file, files);
      if (zipped) {
        out[entry.name] = zipped;
      } else {
        // The tool reported success but the Shapefile is incomplete (a core
        // .shp/.shx/.dbf member is missing). Note it in the job messages so the
        // user isn't left with a silently empty output.
        stdout.push(
          `Warning: "${entry.name}" produced an incomplete Shapefile (missing .shp/.shx/.dbf); no output written.`,
        );
      }
      continue;
    }
    const bytes = files[entry.file];
    if (!bytes) continue;
    if (entry.kind === "raster") {
      const cog = await ensureWhiteboxRasterCog(bytes);
      out[entry.name] = cog;
      stdout.push(`Converted ${entry.file} to a Cloud Optimized GeoTIFF.`);
      continue;
    }
    if (entry.kind === "bytes") {
      out[entry.name] = bytes;
      continue;
    }
    // Skip a vector output that is not a valid FeatureCollection - malformed
    // JSON (e.g. a tool that crashed mid-write) or valid JSON of the wrong
    // shape - rather than letting one bad file reject the whole job and lose
    // every other output. Matches the sidecar path's tolerant handling.
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (isFeatureCollection(parsed)) {
        // When an input vector was aligned to a custom (non-EPSG) raster CRS,
        // geolibre-wasm has no EPSG tag to reproject the GeoJSON output back to
        // WGS84, so restore WGS84 whenever the output carries no explicit CRS
        // (regardless of coordinate magnitude, since projections centered near
        // the data can produce values inside ±180/±90).
        if (
          alignedToNonEpsgRaster &&
          targetRasterCrs &&
          (parsed as { crs?: unknown }).crs == null
        ) {
          try {
            const toWgs84 = await crsTransform(targetRasterCrs.definition, "EPSG:4326");
            const restored = transformFeatureCollectionCoordinates(
              parsed,
              toWgs84,
            ) as FeatureCollection & { crs?: unknown };
            delete restored.crs;
            out[entry.name] = restored;
            continue;
          } catch {
            // Fall through and return the tool's output as-is.
          }
        }
        out[entry.name] = parsed;
      }
    } catch {
      // leave this output out
    }
  }
  // The GeoLibre COG/WMS/XYZ subset extractors type their `output` as a plain
  // string path (not a `raster_out`), so the loop above maps nothing. Surface
  // their single produced result COG as raw bytes so it still reaches the map
  // instead of being silently dropped. Scoped to those tool ids (not "any tool
  // with no typed output") so an unrelated tool's scratch/sidecar/log file is
  // never mistaken for a result and pushed through the raster loader.
  if (outputs.length === 0 && SUBSET_OUTPUT_TOOL_IDS.has(request.tool_id)) {
    for (const [file, bytes] of Object.entries(files)) {
      // Skip files we supplied as inputs (e.g. a local `input` raster written to
      // /work before the run) so an unchanged input isn't re-added as a spurious
      // second layer alongside the real result.
      if (file in input) continue;
      out[file.replace(/\.[^.]+$/, "")] = bytes;
    }
  }
  return job(request.tool_id, "succeeded", stdout, out, null);
}
