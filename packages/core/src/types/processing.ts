/**
 * One step in a {@link ProcessingModel}: a processing tool invoked with a fixed
 * set of parameters. The runner chains steps by feeding each step's output layer
 * into the next step's input layer parameter (`inputParam`, default `"layer"`),
 * so a step's stored `parameters` for that input is ignored for every step after
 * the first.
 */
export interface ProcessingModelStep {
  /** Stable id, unique within the model (used as the React key and run label). */
  id: string;
  /** The processing tool's registry id (e.g. `"buffer"`). */
  toolId: string;
  /** Parameter values keyed by the tool's parameter ids. */
  parameters: Record<string, unknown>;
  /**
   * Which `type: "layer"` parameter receives the previous step's output. Defaults
   * to `"layer"`; set it for tools whose primary input is named differently.
   */
  inputParam?: string;
}

/**
 * What flows along a model edge. Vector nodes exchange FeatureCollections;
 * raster nodes exchange GeoTIFF bytes. A port declaring `"any"` accepts either
 * and is resolved to a concrete kind at run time by whatever is wired into it.
 */
export type ModelPortKind = "vector" | "raster" | "raster-collection" | "boolean" | "any";

/** One connection point on a {@link ModelGraphNode}. */
export interface ModelGraphPort {
  /**
   * Port id, unique within its node and direction. For a tool node's inputs
   * this is the underlying tool parameter id, so wiring an edge and setting the
   * parameter by hand are the same operation.
   */
  id: string;
  label: string;
  kind: ModelPortKind;
  /** Inputs only: the run fails when nothing is wired in and no value is set. */
  required?: boolean;
}

/**
 * What a node does. `input` sources an existing project layer, `tool` runs a
 * processing algorithm, `output` names a result to add back to the map,
 * `iterate-features` and `iterate-rasters` execute loops, `collect-results` gathers
 * iteration outputs, and `conditional-switch` / `conditional-merge` route execution.
 */
export type ModelGraphNodeKind =
  | "input"
  | "tool"
  | "output"
  | "iterate-features"
  | "iterate-rasters"
  | "collect-results"
  | "conditional-switch"
  | "conditional-merge";

/** One node on the Model Builder canvas. */
export interface ModelGraphNode {
  /** Stable id, unique within the graph; referenced by {@link ModelGraphEdge}. */
  id: string;
  kind: ModelGraphNodeKind;
  /** Canvas position in graph coordinates (unscaled by zoom). */
  x: number;
  y: number;
  /** `input` nodes: the project layer id this node sources. */
  layerId?: string;
  /**
   * `tool` nodes: the tool's id within {@link provider}'s registry. Kept
   * separate from the provider so the same short id can exist in both.
   */
  toolId?: string;
  /** `tool` nodes: which registry resolves {@link toolId}. */
  provider?: ModelToolProvider;
  /** `tool` / control nodes: parameter values for configuration. */
  parameters?: Record<string, unknown>;
  /** `output` nodes: the layer name given to the result added to the map. */
  name?: string;
  /** Optional nested body graph for iterator nodes. */
  body?: ProcessingModelGraph;
}

/**
 * A directed connection from one node's output port to another node's input
 * port. Ports are named, so a tool with several inputs (Clip's target and
 * overlay, say) wires each one unambiguously.
 */
export interface ModelGraphEdge {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

/** The node-and-edge graph authored on the Model Builder canvas. */
export interface ProcessingModelGraph {
  nodes: ModelGraphNode[];
  edges: ModelGraphEdge[];
}

/** Which registry a {@link ModelGraphNode.toolId} is resolved against. */
/**
 * `"vector"` and `"whitebox"` are the built-in registries; any other string is
 * the id of a runtime-registered {@link ProcessingToolProvider}. The
 * `string & {}` member keeps the two literals suggested by editors while
 * accepting provider ids.
 */
export type ModelToolProvider = "vector" | "whitebox" | (string & {});

/**
 * A reusable processing pipeline ("model" in QGIS Graphical Modeler / ArcGIS
 * ModelBuilder terms), saved in the project file so it can be reloaded and
 * re-run.
 *
 * Two shapes coexist. {@link steps} is the original strictly linear chain, and
 * remains the only thing older builds understand. {@link graph} is the
 * Model Builder's directed graph, which supports multi-input tools, branches
 * and merges. When both are present `graph` wins; a model saved by the canvas
 * also writes a `steps` projection whenever its graph happens to be a single
 * chain, so older builds can still run it.
 */
export interface ProcessingModel {
  id: string;
  name: string;
  steps: ProcessingModelStep[];
  graph?: ProcessingModelGraph;
}

/**
 * Which dialog family executed a {@link ProcessingRun}. Drives the History
 * panel's re-run routing: each kind maps to the dialog (and store open-flag)
 * that can be reopened pre-filled with the run's parameters.
 */
export type ProcessingRunKind =
  | "vector"
  | "statistics"
  | "network"
  | "whitebox"
  | "raster"
  | "conversion"
  | "algorithm"
  /** A tool of a runtime-registered processing provider (plugin or sidecar adapter). */
  | "provider";

export type ProcessingRunStatus = "success" | "error";

/** Upper bound on persisted processing-history entries (oldest are dropped). */
export const MAX_PROCESSING_HISTORY = 100;

/**
 * One recorded processing tool run (issue #1292). Appended by every processing
 * dialog when a run finishes and persisted in the project file, so a saved
 * project documents how its derived layers were produced. Parameter values are
 * stored exactly as the dialog dispatched them (layer parameters hold layer
 * ids), which is what re-run pre-fills and "Copy as Python" emit.
 */
export interface ProcessingRun {
  /** Stable id, unique within the project (React key and update key). */
  id: string;
  kind: ProcessingRunKind;
  /** The tool's registry id (e.g. `"buffer"`, `"slope"`). */
  toolId: string;
  /** Human-readable tool name captured at run time. */
  toolName: string;
  /** Engine that executed the run: `client`, `wasm`, `sidecar`, `pyodide`, `browser`. */
  engine: string;
  /** Parameter values keyed by the tool's parameter ids. */
  parameters: Record<string, unknown>;
  /** Names of input layers referenced by layer parameters, keyed by layer id. */
  inputLayerNames?: Record<string, string>;
  /** Names of layers the run added to the map. */
  outputLayerNames?: string[];
  /** Input file path/name, for file-based tools (raster/conversion). */
  inputPath?: string;
  /** Output file path/name, for file-based tools (raster/conversion). */
  outputPath?: string;
  /** ISO timestamp of when the run started. */
  startedAt: string;
  /** Wall-clock duration of the run in milliseconds. */
  durationMs?: number;
  status: ProcessingRunStatus;
  /** Error message when `status` is `"error"`. */
  error?: string;
  /** Id of the processing provider that ran the tool (`kind: "provider"`). */
  provider?: string;
  /** Version of the engine that produced the result, when it reports one. */
  engineVersion?: string;
  /** SHA-256 (hex) of each input payload, keyed by parameter id. */
  inputHashes?: Record<string, string>;
  /** Ids of the layers the run added to the map, parallel to `outputLayerNames`. */
  outputLayerIds?: string[];
  /** Who initiated the run (`user`, `assistant`, `plugin`, `mcp`, `batch`, `model`). */
  actor?: string;
}

/**
 * A pending "re-run from History" request. The History panel writes it to the
 * store and opens the target dialog; the dialog consumes it (pre-filling its
 * parameter form) and clears it. `autoRun` asks the dialog to start the run
 * immediately after pre-filling (plain Re-run vs Edit & re-run).
 */
export interface ProcessingRerunRequest {
  kind: ProcessingRunKind;
  toolId: string;
  parameters: Record<string, unknown>;
  /** Engine to preselect, when the dialog offers a choice. */
  engine?: string;
  autoRun?: boolean;
  /**
   * When true (Quick Analysis launches), keep the seeded primary layer
   * selected if the user switches to another compatible tool in the same open
   * dialog session, and clear that seed when the dialog closes.
   */
  carryLayerAcrossTools?: boolean;
}
