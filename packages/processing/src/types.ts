import type { FeatureCollection } from "geojson";
import type { AlgorithmParameter, GeoLibreLayer } from "@geolibre/core";

// Parameter metadata types are owned by @geolibre/core (`types/processing-parameters.ts`)
// so processing-provider descriptors declared in core, and the registries in
// @geolibre/plugins, share one definition with the client-side registries here.
// Re-exported under their original names for every existing consumer.
export type {
  ParameterType,
  GeometryFamily,
  ParameterOption,
  FieldNormalization,
  FieldDirection,
  FieldWeight,
  AlgorithmParameter,
} from "@geolibre/core";

/** A GeoJSON FeatureCollection registered as a queryable DuckDB source. */
export interface DuckDbGeoJsonSource {
  /**
   * FROM-able SQL expression; its geometry column is named `geom`.
   *
   * Trust boundary: this value is interpolated verbatim into SQL by the tools
   * (e.g. `FROM ${sql}`). Implementations MUST produce it from
   * host-controlled input only (the built-in capability uses
   * `ST_Read(<quoted temp file>)`); never embed user-supplied content here, or
   * the consuming tool becomes a SQL-injection vector.
   */
  sql: string;
  /** Drop the registered source. Safe to call once. */
  release: () => Promise<void>;
}

/** Minimal DuckDB-WASM surface a processing tool needs. Injected by the host. */
export interface DuckDbCapability {
  /** Install + load the named extensions (e.g. `["spatial", "h3"]`). */
  ensureExtensions: (names: string[]) => Promise<void>;
  /** Register a FeatureCollection and return a SQL source handle. */
  registerGeoJson: (geojson: FeatureCollection) => Promise<DuckDbGeoJsonSource>;
  /** Run a query and return plain rows. */
  query: (sql: string) => Promise<Record<string, unknown>[]>;
}

/**
 * How a host should present a result layer. A tool whose output is meaningless
 * under the default single-color symbology (a score, an index) asks for the
 * renderer that makes it readable instead of leaving that to the user.
 */
export interface ResultLayerOptions {
  /** Style the layer with a graduated renderer driven by this numeric field. */
  graduatedField?: string;
  /** Color ramp id for the graduated renderer (host default when omitted). */
  colorRamp?: string;
  /** Number of graduated classes (host default when omitted). */
  classCount?: number;
}

/** Lifecycle phase of a streaming vector tool progress update. */
export type VectorToolProgressPhase = "transfer-in" | "running" | "transfer-out" | "complete";

/**
 * Incremental progress event emitted by vector tools and their Web Worker
 * transport during multi-feature or multi-chunk runs.
 */
export interface VectorToolProgress {
  /** Current lifecycle phase of the run. */
  phase: VectorToolProgressPhase;
  /** Number of items (features, groups, or chunks) processed so far in this phase. */
  processed: number;
  /** Total items expected in this phase (`0` when indeterminate). */
  total: number;
  /** Completion percentage clamped to `[0, 100]`. */
  percent: number;
  /** Optional human-readable status message for this step. */
  message?: string;
}

export interface ProcessingContext {
  layers: GeoLibreLayer[];
  parameters: Record<string, unknown>;
  log: (message: string) => void;
  fitBounds?: (bounds: [number, number, number, number]) => void;
  /**
   * Add an algorithm result back to the map as a new GeoJSON layer. Hosts that
   * can style layers honor {@link ResultLayerOptions}; the rest ignore it.
   */
  addResultLayer?: (name: string, geojson: FeatureCollection, options?: ResultLayerOptions) => void;
  /** DuckDB-WASM capability, when the host provides it (browser/desktop). */
  duckdb?: DuckDbCapability;
  /** Current map viewport as [west, south, east, north], when available. */
  viewportBounds?: () => [number, number, number, number] | null;
  /**
   * Abort signal for long-running or networked tools (e.g. Network analysis),
   * so in-flight requests can be cancelled when the host dialog closes.
   */
  signal?: AbortSignal;
  /**
   * Optional incremental progress sink for long-running vector tools.
   * Forwarded live from the Web Worker while the tool executes.
   */
  onProgress?: (progress: VectorToolProgress) => void;
}

export interface ProcessingAlgorithm {
  id: string;
  name: string;
  description: string;
  parameters: AlgorithmParameter[];
  /** Optional grouping label for menus/lists (e.g. "Geometry", "Overlay"). */
  group?: string;
  /** Whether this algorithm can also run on the Python (GeoPandas) sidecar. */
  supportsSidecar?: boolean;
  /**
   * Whether this algorithm can ONLY run on a Python engine (sidecar/Pyodide) —
   * its client `run` is a no-op that defers. The dialog defaults the engine
   * selector to "sidecar" so the tool produces a result on the first run.
   * Implies {@link supportsSidecar}.
   */
  requiresSidecar?: boolean;
  run: (ctx: ProcessingContext) => Promise<void> | void;
}
