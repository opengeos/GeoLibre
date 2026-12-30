import type { FeatureCollection } from "geojson";
import type { GeoLibreLayer } from "./layer";
import type { ModelPortKind } from "./processing";
import type { AlgorithmParameter } from "./processing-parameters";

/**
 * Processing-provider contract.
 *
 * A provider is a bundle of processing tools contributed at runtime, by a plugin
 * or by the host. The Processing menu and the provider tools dialog read the
 * descriptor today; it carries typed ports and permissions so the Model
 * Builder, the batch runner, the assistant and the MCP server can read the
 * same one later.
 * The engine behind a provider may be in-process JavaScript, a Web Worker, the
 * Python sidecar, or an external program reached through a sidecar adapter
 * (QGIS `qgis_process`, OpenQuake); the contract only fixes how a tool is
 * described, started, observed, cancelled and attributed.
 */

/** The engine that actually executes a provider's tools. */
export interface ProcessingProviderEngine {
  /** Stable engine id, e.g. `"qgis-process"`, `"geopandas"`, `"turf"`. */
  id: string;
  /** Engine version as reported by the engine itself, when known. */
  version?: string;
  /** Platform/host note, e.g. `"sidecar"`, `"browser"`, `"wasm"`. */
  platform?: string;
}

/** Where a tool's work runs. */
export type ProviderExecutionMode = "inline" | "worker" | "sidecar-job";

/** Which coordinate reference systems a tool accepts. */
export type ProviderCrsPolicy = "any" | "geographic" | "projected" | "input";

/**
 * What a tool may do, so the host can decide when to ask before a run. A tool
 * declares the union of what any of its parameters can trigger; the host asks
 * before an automated actor (assistant, plugin, MCP) runs a tool with any
 * permission and before anyone runs a `destructive` one.
 */
export type ProviderPermission =
  | "read"
  | "write-project"
  | "write-files"
  | "network"
  | "execute-code"
  | "destructive";

/** One typed connection point of a provider tool (Model Builder port). */
export interface ProviderToolPort {
  /** For inputs: the parameter id the port fills. */
  id: string;
  /** Stable label identifier; the UI translates it. */
  label: string;
  kind: ModelPortKind;
  required?: boolean;
}

/** Typed description of one provider tool, independent of its engine. */
export interface ProviderToolDescriptor {
  /** Globally unique, namespaced id, e.g. `"qgis.native_buffer"`. */
  id: string;
  /** Registry display name (English fallback; `i18nKey` wins when set). */
  name: string;
  description?: string;
  /** Palette/menu group label. */
  group?: string;
  /** Catalog key the host resolves for a translated name/description. */
  i18nKey?: string;
  /** Parameters the user fills in; rendered by the shared parameter fields. */
  parameters: AlgorithmParameter[];
  inputs: ProviderToolPort[];
  outputs: ProviderToolPort[];
  crsPolicy?: ProviderCrsPolicy;
  /** Free-form unit note, e.g. `"distance in layer CRS units"`. */
  unitPolicy?: string;
  executionMode: ProviderExecutionMode;
  supportsCancel?: boolean;
  permissions?: ProviderPermission[];
  /** Platforms the tool is usable on; omitted means everywhere. */
  availability?: Array<"web" | "desktop">;
  /** Ids of reference/acceptance tests that pin the tool's behaviour. */
  referenceTests?: string[];
}

/** Progress of one provider job. */
export interface ProviderJobProgress {
  phase: "queued" | "running" | "complete" | "failed" | "cancelled";
  /** 0–100 when known. */
  percent?: number;
  message?: string;
}

/**
 * Machine-readable record of how an output was produced. Written into the
 * processing history and carried on result layers so a saved project documents
 * the engine, its version, the parameters and the inputs behind each result.
 */
export interface ProvenanceRecord {
  providerId: string;
  toolId: string;
  engine: ProcessingProviderEngine;
  parameters: Record<string, unknown>;
  /** SHA-256 (hex) of each input payload, keyed by parameter/port id. */
  inputHashes?: Record<string, string>;
  /** CRS the engine worked in, when reported. */
  crs?: string;
  startedAt: string;
  finishedAt?: string;
  warnings?: string[];
}

/** One output of a provider job. */
export type ProviderJobOutput =
  | { id: string; kind: "vector"; name?: string; geojson: FeatureCollection }
  | { id: string; kind: "file"; name?: string; path: string; format?: string }
  | { id: string; kind: "value"; name?: string; value: unknown };

export interface ProviderJobResult {
  outputs: ProviderJobOutput[];
  /** Log lines / warnings the engine reported. */
  diagnostics: string[];
  provenance: ProvenanceRecord;
}

/** Handle to a started job: observe, cancel, await. */
export interface ProviderJobHandle {
  id: string;
  /** Subscribe to progress updates; returns an unsubscribe function. */
  onProgress: (listener: (progress: ProviderJobProgress) => void) => () => void;
  cancel: () => void | Promise<void>;
  /** Resolves with the result or rejects with the failure/cancellation. */
  result: Promise<ProviderJobResult>;
}

/** What the host hands a provider when it starts a tool. */
export interface ProviderRunContext {
  /** Project layers, so layer-valued parameters can be resolved by id. */
  layers: GeoLibreLayer[];
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Who asked for the run, for provenance and for deciding whether to ask first. */
  actor?: ProcessingActor;
}

/** Who initiated a processing run. */
export type ProcessingActor = "user" | "assistant" | "plugin" | "mcp" | "batch" | "model";

export interface ProviderHealth {
  available: boolean;
  message?: string;
  engineVersion?: string;
}

/** A processing-tool provider as registered with the host. */
export interface ProcessingToolProvider {
  /** Stable provider id, e.g. `"qgis-process"`. */
  id: string;
  name: string;
  version: string;
  engine: ProcessingProviderEngine;
  tools: ProviderToolDescriptor[];
  run: (
    toolId: string,
    parameters: Record<string, unknown>,
    ctx: ProviderRunContext,
  ) => ProviderJobHandle | Promise<ProviderJobHandle>;
  health?: () => Promise<ProviderHealth>;
}
