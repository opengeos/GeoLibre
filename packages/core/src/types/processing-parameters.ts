/**
 * Parameter metadata shared by every processing registry: the client-side
 * vector/network/statistics registries in `@geolibre/processing`, the Whitebox
 * adapters, and processing-provider descriptors (see `processing-provider.ts`).
 * Lives in core so a provider contributed by a plugin and a built-in tool are
 * described with the same vocabulary and rendered by the same dialog fields.
 */

export type ParameterType =
  | "layer"
  | "layers"
  | "number"
  | "string"
  | "boolean"
  | "select"
  | "field"
  | "path"
  | "field-weights";

/**
 * A single geometry family used to filter layer pickers.
 */
export type GeometryFamily = "point" | "line" | "polygon";

export interface ParameterOption {
  value: string;
  label: string;
}

/** How a numeric field is rescaled before it enters a composite score. */
export type FieldNormalization = "min-max" | "z-score" | "rank" | "quantile";

/** Whether a high raw value is good or bad for the index being built. */
export type FieldDirection = "higher" | "lower";

/**
 * One row of a `type: "field-weights"` parameter: the numeric field, how it is
 * normalized, its relative weight, and which end of the range scores well.
 * Weights are relative — the tool renormalizes them to sum to 1 — so the editor
 * can show a raw weight and a normalized share side by side.
 */
export interface FieldWeight {
  field: string;
  normalization: FieldNormalization;
  /** Relative weight; renormalized against the other rows before scoring. */
  weight: number;
  direction: FieldDirection;
}

export interface AlgorithmParameter {
  id: string;
  label: string;
  type: ParameterType;
  required?: boolean;
  default?: unknown;
  /** Help text shown beneath the field. */
  description?: string;
  /** Options for `type: "select"`. */
  options?: ParameterOption[];
  /** Numeric bounds/step for `type: "number"`. */
  min?: number;
  max?: number;
  step?: number;
  /**
   * Restrict a `type: "layer"` or `type: "layers"` picker to layers with these
   * geometry families.
   */
  geometryFilter?: GeometryFamily[];
  /**
   * For `type: "field"`: the id of the `type: "layer"` parameter whose selected
   * layer supplies the attribute-field options. Defaults to `"layer"`. In a
   * Model Builder descriptor built from a Whitebox tool it names the vector
   * input port instead, and is left unset when the port cannot be told apart.
   */
  fieldSource?: string;
  /**
   * Show this parameter only when another parameter's current value is `in`
   * (or `notIn`) the given list — e.g. hide a value field for operators that
   * ignore it. A hidden parameter is also skipped during required validation.
   * `in` and `notIn` are mutually exclusive.
   */
  visibleWhen?: { param: string; in: string[] } | { param: string; notIn: string[] };
  /** File-dialog filters for `type: "path"` (a native file picker field). */
  fileFilters?: { name: string; extensions: string[] }[];
}
