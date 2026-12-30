// Reactive geospatial dataflow engine and parameterized app schema.
//
// Provides:
// 1. Project-level `AppParameter` definitions (number slider, select dropdown,
//    boolean toggle, date range, and Area-of-Interest polygon) persisted in
//    `.geolibre.json` and interactive in both authoring and published viewer modes.
// 2. Declarative `LayerDerivation` specs on `GeoLibreLayer` for vector tools,
//    parameterized DuckDB SQL queries, and Model Builder graphs.
// 3. A pure, cycle-safe topological dependency planner (`buildReactiveDependencyGraph`,
//    `planReactiveRecompute`) and deterministic input fingerprinting so upstream
//    edits or control changes incrementally recompute only the affected downstream
//    layers in topological order.

import type { FeatureCollection, MultiPolygon, Polygon, Position } from "geojson";
import { lexSql, unquoteSqlSpan } from "./sql-lexer";
import type { GeoLibreLayer, ProcessingModel } from "./types";
import { hasLayerVectorData } from "./vector-dataset-store";

// ---------------------------------------------------------------------------
// Project-level reactive controls (AppParameter)
// ---------------------------------------------------------------------------

/** One option in a `"select"` {@link AppParameter}. */
export interface AppParameterOption {
  value: string;
  label?: string;
}

interface AppParameterBase {
  /** Stable identifier referenced by `{{id}}` in SQL or `parameterBindings`. */
  id: string;
  /** Human-readable control label shown in the App Controls panel. */
  label: string;
  /** Optional helper caption explaining what the parameter controls. */
  description?: string;
}

export interface NumberAppParameter extends AppParameterBase {
  type: "number";
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
}

export interface SelectAppParameter extends AppParameterBase {
  type: "select";
  value: string;
  defaultValue: string;
  options: AppParameterOption[];
}

export interface BooleanAppParameter extends AppParameterBase {
  type: "boolean";
  value: boolean;
  defaultValue: boolean;
}

export interface DateRangeAppParameter extends AppParameterBase {
  type: "date-range";
  /** Inclusive `[startIsoDate, endIsoDate]` pair (YYYY-MM-DD or ISO-8601). */
  value: [string, string];
  defaultValue: [string, string];
  minDate?: string;
  maxDate?: string;
}

export interface AoiAppParameter extends AppParameterBase {
  type: "aoi";
  /** Active Area of Interest geometry, or `null` when unset (whole dataset). */
  value: Polygon | MultiPolygon | null;
  defaultValue: Polygon | MultiPolygon | null;
}

/** A project-level reactive control serialized inside `.geolibre.json`. */
export type AppParameter =
  | NumberAppParameter
  | SelectAppParameter
  | BooleanAppParameter
  | DateRangeAppParameter
  | AoiAppParameter;

export type AppParameterType = AppParameter["type"];
export type AppParameterValue = AppParameter["value"];

// ---------------------------------------------------------------------------
// Declarative layer derivations (LayerDerivation)
// ---------------------------------------------------------------------------

export interface VectorToolLayerDerivation {
  kind: "vector-tool";
  /** Registry tool id in `@geolibre/processing` (e.g. `"buffer"`, `"clip"`, `"simplify"`). */
  toolId: string;
  /** Static parameter values (layer parameters store upstream layer IDs). */
  parameters: Record<string, unknown>;
  /** Maps tool parameter keys to {@link AppParameter.id} values. */
  parameterBindings?: Record<string, string>;
  /** Automatically recompute when upstream layers or bound parameters change (default `true`). */
  autoUpdate?: boolean;
}

export interface SqlQueryLayerDerivation {
  kind: "sql-query";
  engine: "duckdb";
  /** DuckDB SQL statement supporting `{{param_id}}` placeholders. */
  sql: string;
  /** Optional explicit upstream layer IDs (supplemented by table-name matching). */
  upstreamLayerIds?: string[];
  /** Optional explicit parameter IDs (supplemented by `{{param_id}}` scanning). */
  parameterIds?: string[];
  /** Automatically recompute when upstream layers or bound parameters change (default `true`). */
  autoUpdate?: boolean;
}

export interface ModelGraphLayerDerivation {
  kind: "model-graph";
  /** ID of a saved {@link ProcessingModel} in `project.models`. */
  modelId: string;
  /** Target output node ID (or output name) within the model graph. */
  outputNodeId: string;
  /** Optional overrides mapping `"<nodeId>.<paramId>"` to {@link AppParameter.id}. */
  parameterBindings?: Record<string, string>;
  /** Automatically recompute when upstream layers or bound parameters change (default `true`). */
  autoUpdate?: boolean;
}

/** Declarative specification describing how a derived layer is computed. */
export type LayerDerivation =
  | VectorToolLayerDerivation
  | SqlQueryLayerDerivation
  | ModelGraphLayerDerivation;

// ---------------------------------------------------------------------------
// Normalization & validation for project persistence
// ---------------------------------------------------------------------------

const PARAMETER_ID_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

/** True when `id` is a safe, valid {@link AppParameter} identifier. */
export function isValidAppParameterId(id: unknown): id is string {
  return typeof id === "string" && PARAMETER_ID_PATTERN.test(id);
}

function isValidPosition(pos: unknown): pos is Position {
  return (
    Array.isArray(pos) &&
    pos.length >= 2 &&
    typeof pos[0] === "number" &&
    Number.isFinite(pos[0]) &&
    typeof pos[1] === "number" &&
    Number.isFinite(pos[1])
  );
}

function isValidRing(ring: unknown): ring is Position[] {
  return Array.isArray(ring) && ring.length >= 4 && ring.every(isValidPosition);
}

function normalizeAoiGeometry(value: unknown): Polygon | MultiPolygon | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const geom = value as { type?: unknown; coordinates?: unknown };
  if (geom.type === "Polygon" && Array.isArray(geom.coordinates)) {
    if (geom.coordinates.length > 0 && geom.coordinates.every(isValidRing)) {
      return {
        type: "Polygon",
        coordinates: geom.coordinates.map((ring) => ring.map((pt) => [...pt])),
      };
    }
    return null;
  }
  if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
    if (
      geom.coordinates.length > 0 &&
      geom.coordinates.every(
        (poly) => Array.isArray(poly) && poly.length > 0 && poly.every(isValidRing),
      )
    ) {
      return {
        type: "MultiPolygon",
        coordinates: geom.coordinates.map((poly) =>
          (poly as Position[][]).map((ring) => ring.map((pt) => [...pt])),
        ),
      };
    }
    return null;
  }
  return null;
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      seen.add(item.trim());
    }
  }
  return seen.size > 0 ? [...seen] : undefined;
}

/**
 * Coerce an untrusted `appParameters` array from a project JSON file into
 * validated {@link AppParameter} entries. Drops malformed or duplicate-id
 * entries; returns `null` when none survive.
 */
/**
 * Compare two date or ISO-8601 timestamp endpoints chronologically.
 * Parses timestamps via `Date.parse` so timezone offsets (e.g. `+02:00` vs `Z`)
 * compare by true instant. Naive ISO timestamps without an explicit timezone
 * offset (e.g. `2025-01-01T01:00:00`) are interpreted deterministically as UTC
 * rather than host local time so saved projects order identically everywhere.
 */
export function compareDateEndpoints(a: string, b: string): number {
  const toUtcIfNaiveTimestamp = (raw: string): string => {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)) {
      return `${trimmed.replace(" ", "T")}Z`;
    }
    return trimmed;
  };
  const ta = Date.parse(toUtcIfNaiveTimestamp(a));
  const tb = Date.parse(toUtcIfNaiveTimestamp(b));
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta - tb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeAppParameters(raw: unknown): AppParameter[] | null {
  if (!Array.isArray(raw)) return null;
  const result: AppParameter[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (!isValidAppParameterId(obj.id) || seen.has(obj.id)) continue;
    const label =
      typeof obj.label === "string" && obj.label.trim().length > 0 ? obj.label.trim() : obj.id;
    const description =
      typeof obj.description === "string" && obj.description.trim().length > 0
        ? obj.description.trim()
        : undefined;

    switch (obj.type) {
      case "number": {
        const min = typeof obj.min === "number" && Number.isFinite(obj.min) ? obj.min : 0;
        const max =
          typeof obj.max === "number" && Number.isFinite(obj.max) && obj.max >= min
            ? obj.max
            : min + 100;
        const clamp = (n: number) => Math.min(max, Math.max(min, n));
        const rawDefault =
          typeof obj.defaultValue === "number" && Number.isFinite(obj.defaultValue)
            ? clamp(obj.defaultValue)
            : typeof obj.value === "number" && Number.isFinite(obj.value)
              ? clamp(obj.value)
              : min;
        const rawValue =
          typeof obj.value === "number" && Number.isFinite(obj.value)
            ? clamp(obj.value)
            : rawDefault;
        const step =
          typeof obj.step === "number" && Number.isFinite(obj.step) && obj.step > 0
            ? obj.step
            : undefined;
        const unit =
          typeof obj.unit === "string" && obj.unit.trim().length > 0 ? obj.unit.trim() : undefined;
        seen.add(obj.id);
        result.push({
          id: obj.id,
          label,
          ...(description ? { description } : {}),
          type: "number",
          min,
          max,
          value: rawValue,
          defaultValue: rawDefault,
          ...(step !== undefined ? { step } : {}),
          ...(unit ? { unit } : {}),
        });
        break;
      }
      case "select": {
        if (!Array.isArray(obj.options)) continue;
        const options: AppParameterOption[] = [];
        const optValues = new Set<string>();
        for (const opt of obj.options) {
          if (typeof opt === "string" && opt.length > 0 && !optValues.has(opt)) {
            optValues.add(opt);
            options.push({ value: opt });
          } else if (opt && typeof opt === "object" && !Array.isArray(opt)) {
            const o = opt as Record<string, unknown>;
            if (typeof o.value === "string" && o.value.length > 0 && !optValues.has(o.value)) {
              optValues.add(o.value);
              options.push({
                value: o.value,
                ...(typeof o.label === "string" && o.label.trim().length > 0
                  ? { label: o.label.trim() }
                  : {}),
              });
            }
          }
        }
        if (options.length === 0) continue;
        const defaultValue =
          typeof obj.defaultValue === "string" && optValues.has(obj.defaultValue)
            ? obj.defaultValue
            : typeof obj.value === "string" && optValues.has(obj.value)
              ? obj.value
              : options[0].value;
        const value =
          typeof obj.value === "string" && optValues.has(obj.value) ? obj.value : defaultValue;
        seen.add(obj.id);
        result.push({
          id: obj.id,
          label,
          ...(description ? { description } : {}),
          type: "select",
          options,
          value,
          defaultValue,
        });
        break;
      }
      case "boolean": {
        const defaultValue =
          typeof obj.defaultValue === "boolean"
            ? obj.defaultValue
            : typeof obj.value === "boolean"
              ? obj.value
              : false;
        const value = typeof obj.value === "boolean" ? obj.value : defaultValue;
        seen.add(obj.id);
        result.push({
          id: obj.id,
          label,
          ...(description ? { description } : {}),
          type: "boolean",
          value,
          defaultValue,
        });
        break;
      }
      case "date-range": {
        const parsePair = (pair: unknown): [string, string] | null => {
          if (
            Array.isArray(pair) &&
            pair.length === 2 &&
            typeof pair[0] === "string" &&
            typeof pair[1] === "string" &&
            pair[0].trim().length > 0 &&
            pair[1].trim().length > 0
          ) {
            const start = pair[0].trim();
            const end = pair[1].trim();
            return compareDateEndpoints(start, end) <= 0 ? [start, end] : [end, start];
          }
          return null;
        };
        const parsedDefault = parsePair(obj.defaultValue) ?? parsePair(obj.value);
        if (!parsedDefault) continue;
        const parsedValue = parsePair(obj.value) ?? parsedDefault;
        const minDate =
          typeof obj.minDate === "string" && obj.minDate.trim().length > 0
            ? obj.minDate.trim()
            : undefined;
        const maxDate =
          typeof obj.maxDate === "string" && obj.maxDate.trim().length > 0
            ? obj.maxDate.trim()
            : undefined;
        seen.add(obj.id);
        result.push({
          id: obj.id,
          label,
          ...(description ? { description } : {}),
          type: "date-range",
          value: parsedValue,
          defaultValue: parsedDefault,
          ...(minDate ? { minDate } : {}),
          ...(maxDate ? { maxDate } : {}),
        });
        break;
      }
      case "aoi": {
        const defaultValue = normalizeAoiGeometry(obj.defaultValue);
        const value = obj.value === null ? null : (normalizeAoiGeometry(obj.value) ?? defaultValue);
        seen.add(obj.id);
        result.push({
          id: obj.id,
          label,
          ...(description ? { description } : {}),
          type: "aoi",
          value,
          defaultValue,
        });
        break;
      }
    }
  }

  return result.length > 0 ? result : null;
}

/**
 * Coerce an untrusted `layer.derivation` block from a project JSON file into a
 * validated {@link LayerDerivation}, or `null` when absent or malformed.
 */
export function normalizeLayerDerivation(raw: unknown): LayerDerivation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const autoUpdate = typeof obj.autoUpdate === "boolean" ? obj.autoUpdate : true;

  switch (obj.kind) {
    case "vector-tool": {
      if (typeof obj.toolId !== "string" || obj.toolId.trim().length === 0) return null;
      const parameters =
        obj.parameters && typeof obj.parameters === "object" && !Array.isArray(obj.parameters)
          ? { ...(obj.parameters as Record<string, unknown>) }
          : {};
      const parameterBindings = normalizeStringRecord(obj.parameterBindings);
      return {
        kind: "vector-tool",
        toolId: obj.toolId.trim(),
        parameters,
        ...(parameterBindings ? { parameterBindings } : {}),
        ...(autoUpdate === false ? { autoUpdate: false } : { autoUpdate: true }),
      };
    }
    case "sql-query": {
      if (obj.engine !== "duckdb") return null;
      if (typeof obj.sql !== "string" || obj.sql.trim().length === 0) return null;
      const upstreamLayerIds = normalizeStringList(obj.upstreamLayerIds);
      const parameterIds = normalizeStringList(obj.parameterIds);
      return {
        kind: "sql-query",
        engine: "duckdb",
        sql: obj.sql,
        ...(upstreamLayerIds ? { upstreamLayerIds } : {}),
        ...(parameterIds ? { parameterIds } : {}),
        ...(autoUpdate === false ? { autoUpdate: false } : { autoUpdate: true }),
      };
    }
    case "model-graph": {
      if (typeof obj.modelId !== "string" || obj.modelId.trim().length === 0) return null;
      if (typeof obj.outputNodeId !== "string" || obj.outputNodeId.trim().length === 0) return null;
      const parameterBindings = normalizeStringRecord(obj.parameterBindings);
      return {
        kind: "model-graph",
        modelId: obj.modelId.trim(),
        outputNodeId: obj.outputNodeId.trim(),
        ...(parameterBindings ? { parameterBindings } : {}),
        ...(autoUpdate === false ? { autoUpdate: false } : { autoUpdate: true }),
      };
    }
    default:
      return null;
  }
}

/** Return a copy of `parameters` with every control reset to its `defaultValue`. */
export function resetAppParametersToDefaults(parameters: readonly AppParameter[]): AppParameter[] {
  return parameters.map((param) => {
    switch (param.type) {
      case "number":
        return { ...param, value: param.defaultValue };
      case "select":
        return { ...param, value: param.defaultValue };
      case "boolean":
        return { ...param, value: param.defaultValue };
      case "date-range":
        return { ...param, value: [param.defaultValue[0], param.defaultValue[1]] };
      case "aoi":
        return {
          ...param,
          value: param.defaultValue ? normalizeAoiGeometry(param.defaultValue) : null,
        };
    }
  });
}

// ---------------------------------------------------------------------------
// SQL parameter extraction & safe literal interpolation
// ---------------------------------------------------------------------------

const SQL_PARAM_PLACEHOLDER = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]{0,63})(?:\.(start|end))?\s*\}\}/g;

/** Extract unique {@link AppParameter} IDs referenced by `{{id}}` placeholders in `sql`. */
export function extractSqlParameterIds(sql: string): string[] {
  const seen = new Set<string>();
  for (const span of lexSql(sql)) {
    if (span.kind !== "code") continue;
    let match: RegExpExecArray | null;
    SQL_PARAM_PLACEHOLDER.lastIndex = 0;
    while ((match = SQL_PARAM_PLACEHOLDER.exec(span.text)) !== null) {
      seen.add(match[1]);
    }
  }
  return [...seen];
}

function sqlQuoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Substitute `{{param_id}}` (and `{{param_id.start}}` / `{{param_id.end}}` for
 * date ranges) in a DuckDB SQL template with safely escaped SQL literals.
 *
 * Placeholders inside single-quoted string literals, double-quoted identifiers,
 * dollar-quoted strings, or SQL comments are preserved untouched. Unknown
 * placeholders are also left untouched. Negative numbers are parenthesized so
 * expressions like `x-{{n}}` never form a `--` SQL comment. Throws when a
 * number parameter is non-finite.
 */
export function interpolateSqlParameters(
  sql: string,
  paramsById: ReadonlyMap<string, AppParameter>,
): string {
  return lexSql(sql)
    .map((span) => {
      if (span.kind !== "code") return span.text;
      SQL_PARAM_PLACEHOLDER.lastIndex = 0;
      return span.text.replace(
        SQL_PARAM_PLACEHOLDER,
        (fullMatch, id: string, subfield: "start" | "end" | undefined) => {
          const param = paramsById.get(id);
          if (!param) return fullMatch;
          switch (param.type) {
            case "number":
              if (!Number.isFinite(param.value)) {
                throw new Error(`Parameter "${id}" has a non-finite numeric value.`);
              }
              return param.value < 0 ? `(${String(param.value)})` : String(param.value);
            case "boolean":
              return param.value ? "TRUE" : "FALSE";
            case "select":
              return sqlQuoteLiteral(param.value);
            case "date-range":
              if (subfield === "end") return sqlQuoteLiteral(param.value[1]);
              return sqlQuoteLiteral(param.value[0]);
            case "aoi":
              if (!param.value) return "NULL";
              return `ST_GeomFromGeoJSON(${sqlQuoteLiteral(JSON.stringify(param.value))})`;
          }
        },
      );
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Tool parameter binding resolution (including AOI -> synthetic layer)
// ---------------------------------------------------------------------------

/**
 * Coerce a bound parameter value to match a tool parameter's declared schema
 * type (e.g. a numeric slider bound to `select-by-value`'s string `value`).
 */
export function coerceBoundParameterValue(
  value: unknown,
  expectedType: string | undefined,
): unknown {
  if (expectedType === "string" || expectedType === "select" || expectedType === "field") {
    if (typeof value === "number" || typeof value === "boolean") return String(value);
  } else if (expectedType === "number") {
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  } else if (expectedType === "boolean") {
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (lowered === "true" || lowered === "1") return true;
      if (lowered === "false" || lowered === "0") return false;
    } else if (typeof value === "number") {
      return value !== 0;
    }
  }
  return value;
}

export function resolveToolParametersWithBindings(
  derivation: VectorToolLayerDerivation,
  paramsById: ReadonlyMap<string, AppParameter>,
  syntheticIdPrefix = "__geolibre_param_aoi",
  parameterDefs?: readonly { id: string; type: string }[],
): {
  parameters: Record<string, unknown>;
  syntheticLayers: Array<{ id: string; name: string; geojson: FeatureCollection }>;
} {
  const parameters: Record<string, unknown> = { ...derivation.parameters };
  const syntheticLayers: Array<{ id: string; name: string; geojson: FeatureCollection }> = [];
  const expectedTypeById = parameterDefs
    ? new Map(parameterDefs.map((def) => [def.id, def.type] as const))
    : null;

  if (derivation.parameterBindings) {
    for (const [toolParamKey, appParamId] of Object.entries(derivation.parameterBindings)) {
      const param = paramsById.get(appParamId);
      if (!param) continue;
      if (param.type === "aoi") {
        if (param.value) {
          const syntheticId = `${syntheticIdPrefix}_${appParamId}`;
          syntheticLayers.push({
            id: syntheticId,
            name: param.label,
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: { parameterId: param.id, label: param.label },
                  geometry: param.value,
                },
              ],
            },
          });
          parameters[toolParamKey] = syntheticId;
        } else {
          delete parameters[toolParamKey];
        }
      } else if (param.type === "date-range") {
        parameters[toolParamKey] = [param.value[0], param.value[1]];
      } else {
        parameters[toolParamKey] = coerceBoundParameterValue(
          param.value,
          expectedTypeById?.get(toolParamKey),
        );
      }
    }
  }

  return { parameters, syntheticLayers };
}

// ---------------------------------------------------------------------------
// Dependency graph extraction & incremental topological planner
// ---------------------------------------------------------------------------

// DuckDB reserved keywords cannot be used as unquoted identifiers, so a layer
// named e.g. "Group" is prefixed with `t_` to stay valid in SQL queries.
const RESERVED_SQL_TABLE_NAMES = new Set([
  "all",
  "analyse",
  "analyze",
  "and",
  "any",
  "array",
  "as",
  "asc",
  "asymmetric",
  "both",
  "case",
  "cast",
  "check",
  "collate",
  "column",
  "constraint",
  "create",
  "default",
  "deferrable",
  "desc",
  "describe",
  "distinct",
  "do",
  "else",
  "end",
  "except",
  "false",
  "fetch",
  "for",
  "foreign",
  "from",
  "grant",
  "group",
  "having",
  "in",
  "initially",
  "intersect",
  "into",
  "lateral",
  "leading",
  "limit",
  "not",
  "null",
  "offset",
  "on",
  "only",
  "or",
  "order",
  "pivot",
  "placing",
  "primary",
  "qualify",
  "references",
  "returning",
  "select",
  "show",
  "some",
  "symmetric",
  "table",
  "then",
  "to",
  "trailing",
  "true",
  "union",
  "unique",
  "using",
  "variadic",
  "when",
  "where",
  "window",
  "with",
  "anti",
  "asof",
  "by",
  "glob",
  "ilike",
  "like",
  "macro",
  "map",
  "positional",
  "semi",
  "struct",
  "summarize",
  "try_cast",
  "unpivot",
  "values",
  "virtual",
]);

function sanitizeSqlTableIdentifier(layerName: string, layerId: string): string {
  const base = layerName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_/, "")
    .replace(/_$/, "");
  if (!base) {
    return `layer_${layerId.replace(/[^a-z0-9]+/gi, "_")}`;
  }
  if (!/^[a-z_]/.test(base) || RESERVED_SQL_TABLE_NAMES.has(base)) {
    return `t_${base}`;
  }
  return base;
}

/**
 * Assign a unique SQL Workspace table name to each layer that carries an
 * in-memory GeoJSON FeatureCollection. Shared by the SQL Workspace registration,
 * UI preview, and reactive SQL dependency graph so table names cannot drift.
 */
export function assignSqlTableNames<
  L extends Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId" | "geoarrow">,
>(layers: readonly L[]): Array<{ layer: L; tableName: string }> {
  const assigned: Array<{ layer: L; tableName: string }> = [];
  const usedNames = new Set<string>();
  for (const layer of layers) {
    if (!hasLayerVectorData(layer)) continue;
    const baseName = sanitizeSqlTableIdentifier(layer.name, layer.id);
    let tableName = baseName;
    let suffix = 2;
    while (usedNames.has(tableName)) {
      tableName = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(tableName);
    assigned.push({ layer, tableName });
  }
  return assigned;
}

/** Extract lowercased table-name -> layerId mapping matching SQL Workspace registration order. */
function buildSqlTableNameMap(
  layers: readonly Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId">[],
  excludeLayerId?: string,
): Map<string, string> {
  const eligible =
    excludeLayerId !== undefined ? layers.filter((layer) => layer.id !== excludeLayerId) : layers;
  const map = new Map<string, string>();
  for (const { layer, tableName } of assignSqlTableNames(eligible)) {
    map.set(tableName.toLowerCase(), layer.id);
  }
  return map;
}

const SQL_FROM_TERMINATORS = new Set([
  "where",
  "group",
  "order",
  "having",
  "limit",
  "offset",
  "fetch",
  "union",
  "except",
  "intersect",
  "window",
  "qualify",
  "select",
  "set",
  "values",
  "returning",
  "on",
  "using",
  "join",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "natural",
  "semi",
  "anti",
  "positional",
  "asof",
]);

const SQL_RELATION_MODIFIERS = new Set(["lateral", "only"]);

/**
 * Extract lowercased table identifiers appearing in SQL relation positions
 * (`FROM`, `JOIN`, and comma-separated `FROM` lists), ignoring string literals,
 * comments, column names, and aliases.
 */
function extractSqlRelationIdentifiers(sql: string): Set<string> {
  interface SqlToken {
    kind: "word" | "quoted" | "punct";
    value: string;
  }
  const tokens: SqlToken[] = [];
  for (const span of lexSql(sql)) {
    if (span.kind !== "code") {
      // Preserve double-quoted identifiers (e.g. FROM "airports"), ignore strings/comments.
      if (span.kind === "double-quoted") {
        const unquoted = unquoteSqlSpan(span).toLowerCase();
        if (unquoted) tokens.push({ kind: "quoted", value: unquoted });
      }
      continue;
    }
    const re = /[a-zA-Z_][a-zA-Z0-9_$]*|[(),.;]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(span.text)) !== null) {
      const raw = m[0];
      if (raw.length === 1 && "(),.;".includes(raw)) {
        tokens.push({ kind: "punct", value: raw });
      } else {
        tokens.push({ kind: "word", value: raw.toLowerCase() });
      }
    }
  }

  const SQL_SUBQUERY_LEADERS = new Set([
    "from",
    "join",
    "in",
    "exists",
    "any",
    "all",
    "some",
    "union",
    "except",
    "intersect",
    "as",
    "on",
    "where",
    "and",
    "or",
    "not",
    "select",
    "case",
    "when",
    "then",
    "else",
    "having",
    "values",
    "lateral",
  ]);

  const relations = new Set<string>();
  const scopeStack: Array<{
    inFromList: boolean;
    expectingRelation: boolean;
    isFunctionArgs: boolean;
  }> = [{ inFromList: false, expectingRelation: false, isFunctionArgs: false }];
  const topScope = () => scopeStack[scopeStack.length - 1];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct") {
      if (tok.value === "(") {
        // Parentheses open a nested query/expression scope; distinguish function
        // argument lists (e.g. EXTRACT(YEAR FROM col), TRIM(... FROM col)) from
        // subqueries so `FROM` inside function arguments does not create false
        // relation dependencies.
        const prevTok = i > 0 ? tokens[i - 1] : null;
        const isFunctionArgs = prevTok?.kind === "word" && !SQL_SUBQUERY_LEADERS.has(prevTok.value);
        topScope().expectingRelation = false;
        scopeStack.push({ inFromList: false, expectingRelation: false, isFunctionArgs });
      } else if (tok.value === ")") {
        if (scopeStack.length > 1) {
          scopeStack.pop();
        } else {
          topScope().inFromList = false;
          topScope().expectingRelation = false;
          topScope().isFunctionArgs = false;
        }
      } else if (tok.value === ",") {
        if (topScope().inFromList) {
          topScope().expectingRelation = true;
        }
      } else if (tok.value === ";") {
        topScope().inFromList = false;
        topScope().expectingRelation = false;
      }
      continue;
    }

    const scope = topScope();
    const prevPunct = i > 0 && tokens[i - 1].kind === "punct" ? tokens[i - 1].value : null;

    if (tok.kind === "word" && prevPunct !== ".") {
      if (tok.value === "select") {
        scope.isFunctionArgs = false;
      }
      if (tok.value === "from") {
        if (scope.isFunctionArgs) {
          continue;
        }
        // Track relation identifiers immediately after FROM (and comma-separated
        // tables in the same FROM list) so column references in WHERE/SELECT are ignored.
        scope.expectingRelation = true;
        scope.inFromList = true;
        continue;
      }
      if (tok.value === "join") {
        scope.expectingRelation = true;
        scope.inFromList = false;
        continue;
      }
      if (scope.expectingRelation && SQL_RELATION_MODIFIERS.has(tok.value)) {
        continue;
      }
      if (scope.inFromList && SQL_FROM_TERMINATORS.has(tok.value)) {
        scope.inFromList = false;
        scope.expectingRelation = false;
        continue;
      }
    }

    if (scope.expectingRelation) {
      // Handle optional schema qualification: schema.table
      let relName = tok.value;
      if (
        i + 2 < tokens.length &&
        tokens[i + 1].kind === "punct" &&
        tokens[i + 1].value === "." &&
        tokens[i + 2].kind !== "punct"
      ) {
        relName = tokens[i + 2].value;
        i += 2;
      }
      // Skip table-valued function calls like read_parquet(...)
      const nextTok = i + 1 < tokens.length ? tokens[i + 1] : null;
      if (!(nextTok?.kind === "punct" && nextTok.value === "(")) {
        relations.add(relName);
      }
      scope.expectingRelation = false;
    }
  }

  return relations;
}

/** Find layer IDs whose SQL table names appear in relation positions of `sql`. */
function detectSqlUpstreamLayerIds(
  sql: string,
  layerId: string,
  allLayers: readonly Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId">[],
): string[] {
  const tableMap = buildSqlTableNameMap(allLayers, layerId);
  if (tableMap.size === 0) return [];
  const referenced = extractSqlRelationIdentifiers(sql);
  const matched: string[] = [];
  for (const [tableName, upstreamId] of tableMap.entries()) {
    if (referenced.has(tableName)) {
      matched.push(upstreamId);
    }
  }
  return matched;
}

/**
 * Read a layer's active derivation, falling back to legacy `metadata.sqlQuery`
 * layers. Legacy SQL layers without an explicit `derivation` record only enable
 * `autoUpdate` when their SQL references `{{param}}` placeholders so existing
 * manual/interval SQL layers preserve their historical behavior.
 */
export function getEffectiveLayerDerivation(
  layer: Pick<GeoLibreLayer, "derivation" | "metadata" | "type">,
): LayerDerivation | null {
  if (layer.derivation) return layer.derivation;
  if (layer.type === "geojson" && layer.metadata?.sourceKind === "sql-query") {
    const raw = layer.metadata.sqlQuery as { engine?: unknown; sql?: unknown } | undefined;
    if (raw && raw.engine === "duckdb" && typeof raw.sql === "string" && raw.sql.trim() !== "") {
      return {
        kind: "sql-query",
        engine: "duckdb",
        sql: raw.sql,
        autoUpdate: extractSqlParameterIds(raw.sql).length > 0,
      };
    }
  }
  return null;
}

export interface LayerDependencies {
  upstreamLayerIds: string[];
  parameterIds: string[];
}

/** Default set of vector-tool parameter IDs that reference project layers. */
const DEFAULT_VECTOR_TOOL_LAYER_PARAM_KEYS = new Set([
  "layer",
  "layers",
  "overlay",
  "routes",
  "network",
  "turnTable",
  "stops",
  "incidents",
  "facilities",
  "origins",
  "destinations",
]);

export interface DependencyExtractionOptions {
  /** Current project app parameters (used to skip layer inputs overridden by active bindings). */
  appParameters?: readonly AppParameter[];
  /** Optional lookup returning the layer-valued parameter IDs for a vector tool. */
  getToolLayerParamKeys?: (toolId: string) => ReadonlySet<string> | undefined;
}

/**
 * Extract upstream layer IDs and bound {@link AppParameter} IDs for a derived
 * layer. Non-derived layers (or layers with `autoUpdate === false`) return empty lists.
 */
export function extractDerivationDependencies(
  layer: Pick<GeoLibreLayer, "id" | "derivation" | "metadata" | "type">,
  allLayers: readonly Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId">[],
  models: readonly ProcessingModel[] = [],
  options?: DependencyExtractionOptions,
): LayerDependencies {
  const derivation = getEffectiveLayerDerivation(layer);
  if (!derivation || derivation.autoUpdate === false) {
    return { upstreamLayerIds: [], parameterIds: [] };
  }

  // Retain layer.id in validLayerIds so self-referencing derivations keep their
  // self-edge and are flagged as cycles by planReactiveRecompute.
  const validLayerIds = new Set(allLayers.map((l) => l.id));
  const upstream = new Set<string>();
  const params = new Set<string>();
  const paramsById = options?.appParameters
    ? new Map(options.appParameters.map((p) => [p.id, p] as const))
    : null;

  if (derivation.kind === "vector-tool") {
    const layerParamKeys =
      options?.getToolLayerParamKeys?.(derivation.toolId) ?? DEFAULT_VECTOR_TOOL_LAYER_PARAM_KEYS;
    for (const [paramKey, value] of Object.entries(derivation.parameters)) {
      if (!layerParamKeys.has(paramKey)) continue;
      // If this layer-valued input is bound to an existing AOI control (whether
      // populated or cleared), the tool uses the AOI binding instead of the
      // raw fixed layer ID. If the bound AOI control was deleted, fall back to
      // tracking the raw fixed layer dependency.
      const boundParamId = derivation.parameterBindings?.[paramKey];
      if (boundParamId && paramsById?.get(boundParamId)?.type === "aoi") {
        continue;
      }
      if (typeof value === "string" && validLayerIds.has(value)) {
        upstream.add(value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string" && validLayerIds.has(item)) {
            upstream.add(item);
          }
        }
      }
    }
    if (derivation.parameterBindings) {
      for (const paramId of Object.values(derivation.parameterBindings)) {
        if (paramId) params.add(paramId);
      }
    }
  } else if (derivation.kind === "sql-query") {
    for (const id of derivation.upstreamLayerIds ?? []) {
      if (validLayerIds.has(id)) upstream.add(id);
    }
    for (const id of detectSqlUpstreamLayerIds(derivation.sql, layer.id, allLayers)) {
      upstream.add(id);
    }
    for (const id of derivation.parameterIds ?? []) {
      params.add(id);
    }
    for (const id of extractSqlParameterIds(derivation.sql)) {
      params.add(id);
    }
  } else if (derivation.kind === "model-graph") {
    const model = models.find((m) => m.id === derivation.modelId);
    if (model?.graph) {
      const collectInputLayerIds = (
        nodes: NonNullable<ProcessingModel["graph"]>["nodes"],
      ): void => {
        for (const node of nodes) {
          if (node.kind === "input" && node.layerId && validLayerIds.has(node.layerId)) {
            upstream.add(node.layerId);
          }
          if (node.body) {
            collectInputLayerIds(node.body.nodes);
          }
        }
      };
      collectInputLayerIds(model.graph.nodes);
    }
    if (derivation.parameterBindings) {
      for (const paramId of Object.values(derivation.parameterBindings)) {
        if (paramId) params.add(paramId);
      }
    }
  }

  return {
    upstreamLayerIds: [...upstream],
    parameterIds: [...params],
  };
}

export interface ReactiveDependencyGraph {
  /** Derived layer ID -> its direct upstream layer IDs and bound parameter IDs. */
  dependenciesByLayer: Map<string, LayerDependencies>;
  /** Upstream layer ID -> downstream derived layer IDs that directly depend on it. */
  dependentsByLayer: Map<string, string[]>;
  /** AppParameter ID -> derived layer IDs directly bound to that parameter. */
  dependentsByParameter: Map<string, string[]>;
  /** All reactive derived layer IDs (with `autoUpdate !== false`). */
  derivedLayerIds: string[];
}

/** Build the directed reactive dependency graph across all layers and parameters. */
export function buildReactiveDependencyGraph(
  layers: readonly Pick<
    GeoLibreLayer,
    "id" | "name" | "geojson" | "datasetId" | "derivation" | "metadata" | "type"
  >[],
  appParameters: readonly (Pick<AppParameter, "id"> & Partial<AppParameter>)[] = [],
  models: readonly ProcessingModel[] = [],
  options?: Pick<DependencyExtractionOptions, "getToolLayerParamKeys">,
): ReactiveDependencyGraph {
  const dependenciesByLayer = new Map<string, LayerDependencies>();
  const dependentsByLayer = new Map<string, string[]>();
  const dependentsByParameter = new Map<string, string[]>();
  const derivedLayerIds: string[] = [];

  for (const param of appParameters) {
    dependentsByParameter.set(param.id, []);
  }

  const fullParams = appParameters.filter(
    (p): p is AppParameter => "type" in p && p.type !== undefined,
  );
  const extractionOptions: DependencyExtractionOptions = {
    appParameters: fullParams,
    ...(options?.getToolLayerParamKeys
      ? { getToolLayerParamKeys: options.getToolLayerParamKeys }
      : {}),
  };

  for (const layer of layers) {
    const derivation = getEffectiveLayerDerivation(layer);
    if (!derivation || derivation.autoUpdate === false) continue;
    const deps = extractDerivationDependencies(layer, layers, models, extractionOptions);
    derivedLayerIds.push(layer.id);
    dependenciesByLayer.set(layer.id, deps);

    for (const upId of deps.upstreamLayerIds) {
      const list = dependentsByLayer.get(upId);
      if (list) list.push(layer.id);
      else dependentsByLayer.set(upId, [layer.id]);
    }
    for (const paramId of deps.parameterIds) {
      const list = dependentsByParameter.get(paramId);
      if (list) list.push(layer.id);
      else dependentsByParameter.set(paramId, [layer.id]);
    }
  }

  return {
    dependenciesByLayer,
    dependentsByLayer,
    dependentsByParameter,
    derivedLayerIds,
  };
}

export interface ReactiveRecomputePlan {
  /** Affected derived layer IDs in valid topological execution order. */
  orderedLayerIds: string[];
  /** Affected derived layer IDs that directly participate in a dependency cycle (skipped safely). */
  cycleLayerIds: string[];
  /** Affected derived layer IDs that are not in a cycle themselves but are blocked by an upstream cycle. */
  blockedByCycleLayerIds?: string[];
}

/**
 * Partition unprocessed affected nodes (after Kahn's topological sort) into
 * actual cycle members vs. downstream nodes merely blocked by an upstream cycle.
 */
export function partitionCycleNodes(
  graph: ReactiveDependencyGraph,
  unprocessed: ReadonlySet<string>,
): { cycleLayerIds: string[]; blockedByCycleLayerIds: string[] } {
  const cycleLayerIds: string[] = [];
  const blockedByCycleLayerIds: string[] = [];

  for (const startId of unprocessed) {
    // A node participates in a directed cycle iff it can reach itself along
    // directed edges inside the unprocessed subgraph.
    const visited = new Set<string>();
    const stack: string[] = [];
    for (const next of graph.dependentsByLayer.get(startId) ?? []) {
      if (unprocessed.has(next)) stack.push(next);
    }
    let inCycle = false;
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr === startId) {
        inCycle = true;
        break;
      }
      if (visited.has(curr)) continue;
      visited.add(curr);
      for (const next of graph.dependentsByLayer.get(curr) ?? []) {
        if (unprocessed.has(next) && !visited.has(next)) {
          stack.push(next);
        }
      }
    }
    if (inCycle) cycleLayerIds.push(startId);
    else blockedByCycleLayerIds.push(startId);
  }

  return { cycleLayerIds, blockedByCycleLayerIds };
}

/**
 * Identify all derived layers in the full graph that either directly belong to
 * a cycle (`cycleIds`) or are downstream of any cycle (`blockedByCycleIds`).
 */
export function findGraphCycleSets(graph: ReactiveDependencyGraph): {
  cycleIds: Set<string>;
  blockedByCycleIds: Set<string>;
} {
  const allDerived = new Set(graph.derivedLayerIds);
  const indegree = new Map<string, number>();
  for (const id of allDerived) {
    const deps = graph.dependenciesByLayer.get(id);
    let deg = 0;
    if (deps) {
      for (const upId of deps.upstreamLayerIds) {
        if (allDerived.has(upId)) deg++;
      }
    }
    indegree.set(id, deg);
  }
  const ready: string[] = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  const emitted = new Set<string>();
  for (let head = 0; head < ready.length; head++) {
    const id = ready[head];
    emitted.add(id);
    for (const next of graph.dependentsByLayer.get(id) ?? []) {
      if (!allDerived.has(next)) continue;
      const nextDeg = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, nextDeg);
      if (nextDeg === 0) ready.push(next);
    }
  }
  if (emitted.size === allDerived.size) {
    return { cycleIds: new Set(), blockedByCycleIds: new Set() };
  }
  const unprocessed = new Set<string>();
  for (const id of allDerived) {
    if (!emitted.has(id)) unprocessed.add(id);
  }
  const { cycleLayerIds, blockedByCycleLayerIds } = partitionCycleNodes(graph, unprocessed);
  return {
    cycleIds: new Set(cycleLayerIds),
    blockedByCycleIds: new Set(blockedByCycleLayerIds),
  };
}

/**
 * Order a set of affected derived layer IDs into a valid topological execution
 * plan, classifying any layers that participate in or depend on a cycle
 * anywhere in `graph` as `cycleLayerIds` / `blockedByCycleLayerIds`.
 */
export function orderAffectedSubgraph(
  graph: ReactiveDependencyGraph,
  affected: ReadonlySet<string>,
): ReactiveRecomputePlan {
  if (affected.size === 0) {
    return { orderedLayerIds: [], cycleLayerIds: [], blockedByCycleLayerIds: [] };
  }

  // Classify cycles across the full graph so an affected layer with a cyclic
  // ancestor outside `affected` is still blocked instead of running on stale output.
  const { cycleIds, blockedByCycleIds } = findGraphCycleSets(graph);
  const cycleLayerIds: string[] = [];
  const blockedByCycleLayerIds: string[] = [];
  const schedulable = new Set<string>();
  for (const id of affected) {
    if (cycleIds.has(id)) cycleLayerIds.push(id);
    else if (blockedByCycleIds.has(id)) blockedByCycleLayerIds.push(id);
    else schedulable.add(id);
  }

  if (schedulable.size === 0) {
    return { orderedLayerIds: [], cycleLayerIds, blockedByCycleLayerIds };
  }

  // Kahn topological sort restricted to the acyclic affected subgraph.
  const indegree = new Map<string, number>();
  for (const id of schedulable) {
    const deps = graph.dependenciesByLayer.get(id);
    let deg = 0;
    if (deps) {
      for (const upId of deps.upstreamLayerIds) {
        if (schedulable.has(upId)) deg++;
      }
    }
    indegree.set(id, deg);
  }

  const ready: string[] = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) ready.push(id);
  }

  const orderedLayerIds: string[] = [];
  for (let head = 0; head < ready.length; head++) {
    const id = ready[head];
    orderedLayerIds.push(id);
    for (const next of graph.dependentsByLayer.get(id) ?? []) {
      if (!schedulable.has(next)) continue;
      const nextDeg = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, nextDeg);
      if (nextDeg === 0) ready.push(next);
    }
  }

  return { orderedLayerIds, cycleLayerIds, blockedByCycleLayerIds };
}

/**
 * Compute the minimal topological execution plan for all derived layers affected
 * by `changedLayerIds` and/or `changedParameterIds`.
 *
 * Uses BFS reachability to find the affected subgraph, then delegates cycle
 * classification and Kahn topological ordering to {@link orderAffectedSubgraph}.
 */
export function planReactiveRecompute(
  graph: ReactiveDependencyGraph,
  changedLayerIds: ReadonlySet<string> | readonly string[],
  changedParameterIds: ReadonlySet<string> | readonly string[] = [],
): ReactiveRecomputePlan {
  const affected = new Set<string>();
  const bfsQueue: string[] = [];

  const enqueue = (layerId: string) => {
    if (!affected.has(layerId)) {
      affected.add(layerId);
      bfsQueue.push(layerId);
    }
  };

  for (const layerId of changedLayerIds) {
    for (const downstream of graph.dependentsByLayer.get(layerId) ?? []) {
      enqueue(downstream);
    }
  }
  for (const paramId of changedParameterIds) {
    for (const downstream of graph.dependentsByParameter.get(paramId) ?? []) {
      enqueue(downstream);
    }
  }

  for (let head = 0; head < bfsQueue.length; head++) {
    const current = bfsQueue[head];
    for (const next of graph.dependentsByLayer.get(current) ?? []) {
      enqueue(next);
    }
  }

  return orderAffectedSubgraph(graph, affected);
}

/**
 * Code-level external-access / remote-reader check for automatically executed
 * DuckDB SQL (reactive derivations and scheduled auto-refreshes).
 *
 * Blocks any external file/network reader table functions (including dynamic
 * string concatenation such as `read_parquet('ht' || 'tp://...')`), bare file
 * path relations (`FROM '...'`), statement-level external commands (`COPY`,
 * `ATTACH`, `IMPORT`, `EXPORT`, `LOAD`, `INSTALL`, `PRAGMA`), and any `scheme://`
 * URI token so automatic queries can read only registered in-memory project layers.
 */
const DISALLOWED_AUTO_SQL_FUNCTIONS =
  /(?:\b|")(?:read_[a-z0-9_]+|st_read[a-z0-9_]*|[a-z0-9_]+_(?:scan|query|execute)|parquet_[a-z0-9_]+|iceberg_[a-z0-9_]+|sniff_csv|glob|http[a-z0-9_]*|query|query_table|from_substrait(?:_json)?|duckdb_secrets|which_secret|current_setting|duckdb_settings|getenv)"?\s*\(/i;
/**
 * Unanchored security-sensitive commands that remain blocked anywhere in
 * normalized code (except qualified column references like `t.copy`), even
 * behind wrappers such as `EXPLAIN ANALYZE COPY ...` or
 * `PREPARE p AS CREATE SECRET ...`.
 */
const DISALLOWED_AUTO_SQL_ANYWHERE =
  /(?<!\.)\b(?:attach|call|copy|export|import|load|install|pragma)\b|(?<!\.)\bcreate\s+(?:or\s+replace\s+)?(?:persistent\s+|temporary\s+)?secret\b/i;
/**
 * Statement-initiating DuckDB commands blocked in automatic SQL. Checked in
 * statement positions (statement start, after `;`, after CTE `WITH ... )`,
 * after set operators, and inside subquery `(`) so ordinary unquoted or
 * qualified column references such as `SELECT airports.update, use FROM ...`
 * remain allowed.
 */
const DISALLOWED_AUTO_SQL_STATEMENT_KEYWORDS = new Set([
  "attach",
  "detach",
  "call",
  "copy",
  "export",
  "import",
  "load",
  "install",
  "pragma",
  "table",
  "describe",
  "desc",
  "force",
  "summarize",
  "pivot",
  "unpivot",
  "show",
  "set",
  "reset",
  "use",
  "create",
  "drop",
  "alter",
  "insert",
  "update",
  "delete",
  "truncate",
  "merge",
  "checkpoint",
  "vacuum",
  "analyze",
  "analyse",
  "prepare",
  "execute",
]);
const SUBQUERY_OPEN_PRECEDERS = new Set([
  "as",
  "materialized",
  "from",
  "join",
  "select",
  "where",
  "and",
  "or",
  "not",
  "in",
  "exists",
  "any",
  "all",
  "some",
  "union",
  "intersect",
  "except",
  "with",
  "returning",
  "then",
  "else",
  "when",
  "case",
]);
const EXPR_FOLLOW_OPERATORS = new Set([
  ")",
  ",",
  ".",
  ";",
  "=",
  "!",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
  "|",
  "&",
  ":",
  "is",
  "in",
  "like",
  "ilike",
  "between",
  "and",
  "or",
  "as",
  "then",
  "else",
  "end",
  "from",
  "where",
]);

type AutoSqlCodeToken = { kind: "word" | "literal" | "punct"; value: string };

function tokenizeAutoSqlCode(normalizedCodeOnly: string): AutoSqlCodeToken[] {
  const tokens: AutoSqlCodeToken[] = [];
  let i = 0;
  const n = normalizedCodeOnly.length;
  while (i < n) {
    const ch = normalizedCodeOnly[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (
      (ch === "'" && normalizedCodeOnly[i + 1] === "'") ||
      (ch === '"' && normalizedCodeOnly[i + 1] === '"')
    ) {
      tokens.push({ kind: "literal", value: normalizedCodeOnly.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[a-zA-Z0-9_]/.test(normalizedCodeOnly[end])) end += 1;
      tokens.push({ kind: "word", value: normalizedCodeOnly.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function hasDisallowedAutoSqlStatement(normalizedCodeOnly: string): boolean {
  const tokens = tokenizeAutoSqlCode(normalizedCodeOnly);
  let atStatementStart = true;
  let afterSetOperator = false;
  let afterExplain = false;
  let explainOptionDepth = -1;
  let depth = 0;
  // Tracks WITH-clause state per paren depth so `WITH x AS (SELECT 1) DELETE ...`
  // is recognized as a statement start immediately after the CTE body closes.
  const withState = new Map<number, "expect-cte" | "expect-body" | "in-body" | "after-body">();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    if (tok.kind === "punct" && tok.value === ";") {
      atStatementStart = true;
      afterSetOperator = false;
      afterExplain = false;
      explainOptionDepth = -1;
      withState.clear();
      continue;
    }

    if (withState.get(depth) === "after-body") {
      if (tok.kind === "punct" && tok.value === ",") {
        withState.set(depth, "expect-cte");
        continue;
      }
      withState.delete(depth);
      atStatementStart = true;
    }

    if (tok.kind === "punct" && tok.value === "(") {
      if (afterExplain && explainOptionDepth === -1) {
        explainOptionDepth = depth;
      } else if (withState.get(depth) === "expect-body") {
        withState.set(depth, "in-body");
      }
      depth += 1;
      atStatementStart = false;
      afterSetOperator = false;
      continue;
    }

    if (tok.kind === "punct" && tok.value === ")") {
      depth = Math.max(0, depth - 1);
      if (explainOptionDepth === depth) {
        explainOptionDepth = -1;
        atStatementStart = true;
        afterExplain = true;
        continue;
      }
      if (withState.get(depth) === "in-body") {
        withState.set(depth, "after-body");
      }
      atStatementStart = false;
      afterSetOperator = false;
      continue;
    }

    if (explainOptionDepth !== -1) {
      continue;
    }

    if (atStatementStart || afterSetOperator) {
      if (tok.kind === "word") {
        if (
          afterSetOperator &&
          (tok.value === "all" ||
            tok.value === "distinct" ||
            tok.value === "by" ||
            tok.value === "name")
        ) {
          continue;
        }
        if (tok.value === "explain") {
          afterExplain = true;
          atStatementStart = true;
          afterSetOperator = false;
          continue;
        }
        if (afterExplain && (tok.value === "analyze" || tok.value === "analyse")) {
          afterExplain = false;
          atStatementStart = true;
          continue;
        }
        afterExplain = false;
        if (DISALLOWED_AUTO_SQL_STATEMENT_KEYWORDS.has(tok.value)) {
          return true;
        }
        if (tok.value === "with") {
          withState.set(depth, "expect-cte");
        }
      } else {
        afterExplain = false;
      }
      atStatementStart = false;
      afterSetOperator = false;
      continue;
    }

    if (tok.kind === "word") {
      if (withState.get(depth) === "expect-cte" && tok.value === "as") {
        withState.set(depth, "expect-body");
        continue;
      }

      if (
        !(prev?.kind === "punct" && prev.value === ".") &&
        (tok.value === "union" || tok.value === "intersect" || tok.value === "except")
      ) {
        afterSetOperator = true;
        continue;
      }

      // Check commands immediately inside a subquery/CTE `(` while ignoring
      // function calls like `COALESCE(update, 0)` and parenthesized column
      // expressions like `(use + 1)` or `WHERE (update = 1)`.
      if (
        prev?.kind === "punct" &&
        prev.value === "(" &&
        DISALLOWED_AUTO_SQL_STATEMENT_KEYWORDS.has(tok.value)
      ) {
        const beforeParen = i >= 2 ? tokens[i - 2] : undefined;
        const isFunctionCall =
          beforeParen?.kind === "word" && !SUBQUERY_OPEN_PRECEDERS.has(beforeParen.value);
        if (!isFunctionCall && next !== undefined) {
          const isDeleteFrom =
            tok.value === "delete" && next.kind === "word" && next.value === "from";
          if (isDeleteFrom || !EXPR_FOLLOW_OPERATORS.has(next.value)) {
            return true;
          }
        }
      }

      if (tok.value === "with" && prev?.kind === "punct" && prev.value === "(") {
        withState.set(depth, "expect-cte");
      }
    }
  }
  return false;
}
const DISALLOWED_AUTO_SQL_URI = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//i;
const DISALLOWED_AUTO_SQL_FILE_FROM = /\b(?:from|join)\s*(?:'|\/|\.\.?\/|~\/|[a-z]:[\\/])/i;
const DISALLOWED_AUTO_SQL_QUOTED_FILE_FROM = /\b(?:from|join)\s*"[^"]*[./\\:*][^"]*"/i;
const FROM_LIST_BARE_PATH_PREFIX = /^(?:\/|\.\.?\/|~\/|[a-z]:[\\/])/i;
const FROM_LIST_TERMINATOR =
  /^(?:join|inner|left|right|full|cross|natural|positional|semi|anti|on|using|where|group|having|order|limit|offset|qualify|window|union|intersect|except|fetch|for)\b/i;

/**
 * Inspect top-level (depth-0) comma-separated relations inside `FROM ...` clauses
 * so `FROM airports, 'data.parquet'` or `FROM airports, "data.parquet"` cannot
 * bypass single-target `FROM`/`JOIN` file checks while string literals inside
 * subqueries or `ON`/`WHERE` clauses remain allowed.
 */
function hasFromListFileRelation(normalizedWithQuotedIds: string): boolean {
  const fromRe = /\bfrom\b/gi;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(normalizedWithQuotedIds)) !== null) {
    let i = match.index + match[0].length;
    let depth = 0;
    const len = normalizedWithQuotedIds.length;
    while (i < len) {
      const ch = normalizedWithQuotedIds[i];
      if (ch === "(") {
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) break;
        depth -= 1;
        i += 1;
        continue;
      }
      if (ch === "'") {
        // Placeholder single-quoted string literal (`''`) at depth 0 inside a
        // FROM table list is a DuckDB file replacement scan.
        if (depth === 0) return true;
        i += 1;
        while (i < len && normalizedWithQuotedIds[i] !== "'") i += 1;
        i += 1;
        continue;
      }
      if (ch === '"') {
        const start = i + 1;
        i += 1;
        while (i < len) {
          if (normalizedWithQuotedIds[i] === '"') {
            if (i + 1 < len && normalizedWithQuotedIds[i + 1] === '"') {
              i += 2;
              continue;
            }
            break;
          }
          i += 1;
        }
        if (depth === 0) {
          const content = normalizedWithQuotedIds.slice(start, i);
          if (/[./\\:*]/.test(content)) return true;
        }
        i += 1;
        continue;
      }
      if (depth === 0) {
        if (ch === ";") break;
        const rest = normalizedWithQuotedIds.slice(i);
        if (FROM_LIST_BARE_PATH_PREFIX.test(rest)) return true;
        if (/[a-zA-Z_]/.test(ch)) {
          if (FROM_LIST_TERMINATOR.test(rest)) break;
          const wordMatch = /^[a-zA-Z0-9_]+/.exec(rest);
          i += wordMatch ? wordMatch[0].length : 1;
          continue;
        }
      }
      i += 1;
    }
  }
  return false;
}

export function hasDisallowedAutomaticSqlAccess(sql: string): boolean {
  if (DISALLOWED_AUTO_SQL_URI.test(sql)) return true;
  // Normalize comments to spaces and single-quoted literals to `''` so checks
  // work across comments (e.g. `FROM /* c */ 'file.parquet'` or
  // `read_text /* c */ (...)`) without false positives inside string literals
  // or double-quoted layer names such as `"Copy of Airports"`.
  const spans = lexSql(sql);
  let normalizedWithQuotedIds = "";
  let normalizedCodeOnly = "";
  for (const span of spans) {
    if (span.kind === "code") {
      normalizedWithQuotedIds += span.text;
      normalizedCodeOnly += span.text;
    } else if (span.kind === "single-quoted" || span.kind === "dollar-quoted") {
      // Decode escape/dollar-quoted string literals so E'https:\x2f\x2f...'
      // or octal/unicode escapes cannot hide a remote URI scheme.
      if (DISALLOWED_AUTO_SQL_URI.test(unquoteSqlSpan(span))) return true;
      // Single-quoted or dollar-quoted string literal (`$$...$$`, `$tag$...$tag$`).
      normalizedWithQuotedIds += "''";
      normalizedCodeOnly += "''";
    } else if (span.kind === "double-quoted") {
      normalizedWithQuotedIds += span.text;
      normalizedCodeOnly += '""';
    } else {
      // SQL line or block comment
      normalizedWithQuotedIds += " ";
      normalizedCodeOnly += " ";
    }
  }
  return (
    DISALLOWED_AUTO_SQL_FUNCTIONS.test(normalizedWithQuotedIds) ||
    DISALLOWED_AUTO_SQL_ANYWHERE.test(normalizedCodeOnly) ||
    hasDisallowedAutoSqlStatement(normalizedCodeOnly) ||
    DISALLOWED_AUTO_SQL_FILE_FROM.test(normalizedCodeOnly) ||
    DISALLOWED_AUTO_SQL_QUOTED_FILE_FROM.test(normalizedWithQuotedIds) ||
    hasFromListFileRelation(normalizedWithQuotedIds)
  );
}

// ---------------------------------------------------------------------------
// Deterministic input fingerprinting (prevents redundant recomputes)
// ---------------------------------------------------------------------------

const objectTokens = new WeakMap<object, number>();
let nextObjectToken = 1;

function objectToken(obj: object | null | undefined): number {
  if (!obj) return 0;
  let token = objectTokens.get(obj);
  if (token === undefined) {
    token = nextObjectToken++;
    objectTokens.set(obj, token);
  }
  return token;
}

/**
 * Compute a lightweight fingerprint representing every input that can change a
 * derived layer's output (derivation spec, upstream layer data/filters, bound
 * parameter values, and referenced model graph).
 */
export function computeDerivationFingerprint(
  layer: Pick<GeoLibreLayer, "id" | "derivation" | "metadata" | "type">,
  deps: LayerDependencies,
  layersById: ReadonlyMap<
    string,
    Pick<
      GeoLibreLayer,
      "id" | "name" | "geojson" | "datasetId" | "timeFilter" | "quickFilters" | "filterExpression"
    >
  >,
  paramsById: ReadonlyMap<string, AppParameter>,
  modelsById?: ReadonlyMap<string, ProcessingModel>,
): string {
  const derivation = getEffectiveLayerDerivation(layer);
  if (!derivation) return "";

  const upstreamParts = deps.upstreamLayerIds.map((id) => {
    const up = layersById.get(id);
    if (!up) return `${id}:missing`;
    return `${id}:${up.name}:${up.datasetId ?? ""}:${objectToken(up.geojson)}:${objectToken(up.filterExpression)}:${objectToken(up.quickFilters)}:${objectToken(up.timeFilter)}`;
  });

  const paramParts = deps.parameterIds.map((id) => {
    const p = paramsById.get(id);
    return p ? `${id}:${JSON.stringify(p.value)}` : `${id}:missing`;
  });

  const modelPart =
    derivation.kind === "model-graph" && modelsById
      ? `model:${objectToken(modelsById.get(derivation.modelId)?.graph)}`
      : "";

  return `${JSON.stringify(derivation)}|u:${upstreamParts.join(",")}|p:${paramParts.join(",")}|${modelPart}`;
}
