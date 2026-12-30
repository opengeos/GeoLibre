import {
  DEFAULT_LAYER_STYLE,
  VECTOR_COLOR_RAMPS,
  mercatorMetersPerPixelAtZoom0,
  mergeCategorizedStops,
  readSimpleStyleNumberLookup,
  isStrokeDashPattern,
  readsSimpleStyleProperties,
  type LabelStyle,
  type LayerStyle,
  type VectorStyleStop,
} from "@geolibre/core";
import { heatmapColorRampExpression, heatmapWeightMax } from "./style-mapper";
import { readQueryStyleFillPattern } from "./query-style-fill-pattern";

const MIN_LAYER_ZOOM = DEFAULT_LAYER_STYLE.minZoom;
const MAX_LAYER_ZOOM = DEFAULT_LAYER_STYLE.maxZoom;

function heatmapRampName(value: unknown): string | null {
  const serialized = JSON.stringify(value);
  return (
    VECTOR_COLOR_RAMPS.find(
      (ramp) => JSON.stringify(heatmapColorRampExpression(ramp.colors)) === serialized,
    )?.value ?? null
  );
}

function heatmapWeightProperty(
  value: unknown,
  /** The field maximum of the layer's embedded data, for a divided weight. */
  fieldMax: (property: string) => number | null = () => null,
): string | null {
  if (value === undefined || value === 1) return "";
  if (!Array.isArray(value)) return null;

  let expression = value;
  // GeoLibre's own export divides by the field maximum (`heatmapWeightMax`),
  // which render re-derives from the data. Any other divisor is an authored
  // scale GeoLibre cannot keep, so it stays unsupported (and warned about).
  if (expression.length === 3 && expression[0] === "/" && typeof expression[2] === "number") {
    const divisor = expression[2];
    const property = heatmapWeightProperty(expression[1]);
    return property && fieldMax(property) === divisor ? property : null;
  }
  if (expression.length === 3 && expression[0] === "max" && expression[1] === 0) {
    expression = expression[2];
  }
  if (!Array.isArray(expression)) return null;
  if (
    expression.length === 3 &&
    expression[0] === "to-number" &&
    expression[2] === 0 &&
    Array.isArray(expression[1])
  ) {
    expression = expression[1];
  }
  return expression.length === 2 && expression[0] === "get" && typeof expression[1] === "string"
    ? expression[1]
    : null;
}

/** The `text-anchor` values GeoLibre's {@link LabelStyle.anchor} accepts. */
const VALID_LABEL_ANCHORS = new Set<string>([
  "center",
  "left",
  "right",
  "top",
  "bottom",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);

/**
 * Everything a parsed Mapbox GL style contributes to a layer's symbology. The
 * {@link style} patch and {@link labels} patch are kept separate so the caller
 * can merge each over the layer's existing style (labels are a nested object).
 */
export interface MapboxStyleImportResult {
  /**
   * Flat {@link LayerStyle} fields recovered from the style's paint/layout (fill,
   * stroke, radius, renderer mode, extrusion, heatmap, zoom range). Only keys the
   * importer could determine are present, so it merges cleanly over the layer's
   * current style and leaves everything else untouched.
   */
  style: Partial<Omit<LayerStyle, "labels">>;
  /**
   * Label fields recovered from a `symbol` layer, or `null` when the style had no
   * label layer. When present it always includes `enabled: true`.
   */
  labels: Partial<LabelStyle> | null;
  /**
   * Notes about anything that could not be represented exactly (an unrecognized
   * expression, a data-driven opacity, a cluster source), so the import never
   * silently drops symbology.
   */
  warnings: string[];
  /**
   * How many of the style's render layers the importer understood (fill,
   * fill-extrusion, line, circle, heatmap, symbol). Zero means the file carried
   * no vector symbology to apply.
   */
  matchedLayerCount: number;
}

/** A minimal structural view of a Mapbox GL layer, so tests need no full spec. */
interface RawStyleLayer {
  metadata?: unknown;
  id?: unknown;
  type?: unknown;
  paint?: Record<string, unknown> | null;
  layout?: Record<string, unknown> | null;
  filter?: unknown;
  minzoom?: unknown;
  maxzoom?: unknown;
}

/** The recovered color renderer for one color paint property. */
interface ParsedColor {
  /** The flat/fallback color (used for `single` and as the mode fallback). */
  color?: string;
  mode?: LayerStyle["vectorStyleMode"];
  property?: string;
  stops?: VectorStyleStop[];
  expression?: string;
  rules?: LayerStyle["vectorRules"];
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * A number paint value, also read through the simplestyle lookup the exporter
 * writes when a layer has `simpleStyleEnabled`: the bare
 * `["to-number", ["coalesce", ["get", key], base], base]` gives `base`. For an
 * opacity (`foldsOpacity`), the exporter's fold `["*", lookup, opacity]` gives
 * `base * opacity`, the same value a flat export of that layer carries; the
 * exporter never folds anything into a width, so there it stays unread.
 * `key` is the simplestyle property the paint value's own lookup reads (as
 * `stroke-opacity` for `line-opacity`); a lookup of another property is not
 * the exporter's and stays unread, since the renderer would read `key`.
 */
function asLayerNumber(
  value: unknown,
  key: SimpleStyleNumberKey,
  foldsOpacity = false,
): number | null {
  const flat = asFiniteNumber(value);
  if (flat !== null) return flat;
  const array = asArray(value);
  if (!array) return null;
  const read = (node: unknown) => {
    const lookup = readSimpleStyleNumberLookup(node);
    return lookup?.property === key ? lookup : null;
  };
  if (foldsOpacity && array[0] === "*" && array.length === 3) {
    const lookup = read(array[1]);
    const scale = asFiniteNumber(array[2]);
    return lookup && scale !== null ? lookup.base * scale : null;
  }
  return read(array)?.base ?? null;
}

/** The simplestyle number properties the exporter's lookups read. */
type SimpleStyleNumberKey = NonNullable<ReturnType<typeof readSimpleStyleNumberLookup>>["property"];

/** The paint properties the exporter writes simplestyle lookups into and the import reads. */
const SIMPLE_STYLE_PAINT = [
  "fill-color",
  "fill-opacity",
  "fill-outline-color",
  "line-color",
  "line-width",
  "line-opacity",
  "circle-color",
  "circle-opacity",
  "circle-stroke-opacity",
] as const;

/**
 * Warn (rather than silently keep the old value) when a numeric paint property
 * is present but data-driven in a shape the importer cannot flatten, mirroring
 * how `fill-opacity` is handled.
 */
function warnUnreadableNumber(value: unknown, description: string, warnings: string[]): void {
  // Plain numbers only: the callers apply no simplestyle lookup, so a lookup here is unread.
  if (value !== undefined && asFiniteNumber(value) === null) {
    warnings.push(
      `The ${description} is data-driven in a way that could not be read; the layer keeps its current ${description}.`,
    );
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Whether the style's author leaves this layer drawn.
 *
 * The spec makes `visibility` a plain enum, `"visible"` or `"none"`, so only the literal `"none"`
 * hides a layer. Anything else a non-conformant style puts there counts as drawn, which leaves the
 * layer importable rather than silently dropped.
 */
function isDrawn(layer: RawStyleLayer): boolean {
  return asString((layer.layout ?? {}).visibility) !== "none";
}

/** Match `["get", "prop"]`, returning the property name. */
function getProperty(node: unknown): string | null {
  const array = asArray(node);
  if (!array || array[0] !== "get") return null;
  return asString(array[1]);
}

/** Match a feature-property `get`, excluding the 3-argument object lookup. */
function getFeatureProperty(node: unknown): string | null {
  const array = asArray(node);
  if (!array || array.length !== 2) return null;
  return getProperty(array);
}

/**
 * Match the field text-field / categorized input shapes the exporter emits,
 * returning the underlying property name:
 * `["to-string", ["get", p]]`, `["to-string", ["coalesce", ["get", p], ""]]`,
 * or `["to-number", ["get", p], fallback]`. Also accepts a bare `["get", p]`,
 * which a hand-written or third-party style commonly uses as a match/interpolate
 * input or a text-field.
 */
function wrappedProperty(node: unknown): string | null {
  const bare = getProperty(node);
  if (bare) return bare;
  const array = asArray(node);
  if (!array) return null;
  const op = array[0];
  if (op === "to-string" || op === "to-number") {
    const inner = array[1];
    const direct = getProperty(inner);
    if (direct) return direct;
    const innerArray = asArray(inner);
    if (innerArray && innerArray[0] === "coalesce") {
      return getProperty(innerArray[1]);
    }
  }
  return null;
}

/**
 * Reverse a color paint value (string or MapLibre expression) back into a
 * GeoLibre renderer. Recognizes the exact shapes the exporter produces:
 * `match` (categorized), `step` over a numeric field (graduated), and `case`
 * (rule-based); any other expression is preserved as an `expression` renderer.
 * A `coalesce` simplestyle wrapper is unwrapped first. `interpolate` over a
 * numeric field is also read as graduated, for styles GeoLibre exported before
 * the graduated renderer became discrete and for hand-written styles.
 */
function parseColorValue(value: unknown, warnings: string[]): ParsedColor {
  const flat = asString(value);
  if (flat !== null) return { color: flat, mode: "single" };

  const array = asArray(value);
  if (!array) return {};

  // Unwrap the simplestyle per-feature override the exporter wraps colors in
  // (`["coalesce", ["get", key], base]`) and read the base renderer.
  if (array[0] === "coalesce" && array.length === 3 && getFeatureProperty(array[1]) !== null) {
    return parseColorValue(array[2], warnings);
  }

  // Unwrap the polygon-outline geometry guard the exporter wraps line colors in
  // (`["case", ["==", ["geometry-type"], "Polygon"], stroke, vectorColor]`) so a
  // line-only categorized/graduated layer recovers its renderer from the else
  // branch. Only this specific 4-element shape, not a real rule-based `case`.
  // Accepted ambiguity: a genuine one-rule rule-based `case` whose sole rule
  // filters on `geometry-type == "Polygon"` would be read as this guard; that
  // exact shape is vanishingly rare and structurally indistinguishable.
  if (array[0] === "case" && array.length === 4 && isPolygonGeometryTest(array[1])) {
    return parseColorValue(array[3], warnings);
  }

  if (array[0] === "match") return parseMatch(array, warnings);
  if (array[0] === "step") return parseStepColor(array, warnings);
  if (array[0] === "interpolate") return parseInterpolateColor(array, warnings);
  if (array[0] === "case") return parseCase(array);

  // An expression GeoLibre did not author (or cannot classify): keep it verbatim
  // so the styling still renders through the `expression` renderer.
  return { mode: "expression", expression: JSON.stringify(value) };
}

/** Whether a node is `["==", ["geometry-type"], "Polygon"]`. */
function isPolygonGeometryTest(node: unknown): boolean {
  const array = asArray(node);
  if (!array || array[0] !== "==" || array.length !== 3) return false;
  const left = asArray(array[1]);
  return !!left && left[0] === "geometry-type" && array[2] === "Polygon";
}

/** Parse `["match", ["to-string", ["get", p]], v1, c1, ..., fallback]`. */
function parseMatch(array: unknown[], warnings: string[]): ParsedColor {
  const property = wrappedProperty(array[1]);
  // match with an odd tail (pairs + fallback); need at least one pair.
  const body = array.slice(2);
  const fallback = asString(body[body.length - 1]);
  if (!property || fallback === null || body.length < 3) {
    warnings.push(
      "A `match` color expression could not be read as a categorized renderer; kept it as a raw expression.",
    );
    return { mode: "expression", expression: JSON.stringify(array) };
  }
  const stops: VectorStyleStop[] = [];
  let droppedArm = false;
  for (let index = 0; index < body.length - 1; index += 2) {
    const rawValue = body[index];
    const color = asString(body[index + 1]);
    // A non-string arm color (an expression or rgba object) has no flat-color
    // equivalent; skip it but flag the loss rather than dropping it silently.
    if (color === null) {
      droppedArm = true;
      continue;
    }
    // A match arm's label may be an array of values sharing one output
    // (`["match", input, [v1, v2], color, ...]`); expand each into its own stop.
    // Spellings of one category, which the exporter writes this way, merge back below.
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const raw of values) {
      stops.push({
        value: typeof raw === "number" ? raw : String(raw),
        color,
      });
    }
  }
  if (droppedArm) {
    warnings.push("Some categorized categories used a non-flat color and were skipped.");
  }
  return {
    mode: "categorized",
    property,
    stops: mergeCategorizedStops(stops),
    color: fallback,
  };
}

/**
 * Parse `["step", ["to-number", ["get", p], v1], c1, v2, c2, ...]` as a
 * graduated color renderer, the shape the exporter writes. The base output is
 * the first class's color and the input's `to-number` fallback is that class's
 * lower bound, so the leading stop is recovered from the input rather than the
 * pairs. A `step` over a different input (`zoom`) is not graduated color, so it
 * is preserved as an expression.
 */
function parseStepColor(array: unknown[], warnings: string[]): ParsedColor {
  const property = wrappedProperty(array[1]);
  const firstValue = asFiniteNumber(asArray(array[1])?.[2]);
  const firstColor = asString(array[2]);
  if (!property || firstValue === null || firstColor === null) {
    return { mode: "expression", expression: JSON.stringify(array) };
  }
  const body = array.slice(3);
  const stops: VectorStyleStop[] = [{ value: firstValue, color: firstColor }];
  let droppedStop = false;
  for (let index = 0; index + 1 < body.length; index += 2) {
    const value = asFiniteNumber(body[index]);
    const color = asString(body[index + 1]);
    if (value === null || color === null) {
      droppedStop = true;
      continue;
    }
    stops.push({ value, color });
  }
  if (droppedStop && stops.length >= 2) {
    warnings.push("Some graduated stops used a non-flat color and were skipped.");
  }
  if (stops.length < 2) {
    warnings.push(
      "A `step` color expression had too few classes to read as a graduated renderer; kept it as a raw expression.",
    );
    return { mode: "expression", expression: JSON.stringify(array) };
  }
  return { mode: "graduated", property, stops };
}

/**
 * Parse `["interpolate", ["linear"], ["to-number", ["get", p], x], v1, c1, ...]`
 * as a graduated color renderer. Retained for styles GeoLibre exported before
 * its graduated renderer became discrete, and for hand-written continuous
 * ramps. A different interpolation input (`zoom`, `heatmap-density`) is not
 * graduated color, so it is preserved as an expression.
 */
function parseInterpolateColor(array: unknown[], warnings: string[]): ParsedColor {
  const property = wrappedProperty(array[2]);
  if (!property) {
    return { mode: "expression", expression: JSON.stringify(array) };
  }
  const body = array.slice(3);
  const stops: VectorStyleStop[] = [];
  let droppedStop = false;
  for (let index = 0; index + 1 < body.length; index += 2) {
    const value = asFiniteNumber(body[index]);
    const color = asString(body[index + 1]);
    if (value === null || color === null) {
      droppedStop = true;
      continue;
    }
    stops.push({ value, color });
  }
  if (droppedStop && stops.length >= 2) {
    warnings.push("Some graduated stops used a non-flat color and were skipped.");
  }
  if (stops.length < 2) {
    warnings.push(
      "An `interpolate` color expression had too few stops to read as a graduated renderer; kept it as a raw expression.",
    );
    return { mode: "expression", expression: JSON.stringify(array) };
  }
  return { mode: "graduated", property, stops };
}

/** Parse `["case", filter1, color1, ..., elseColor]` as a rule-based renderer. */
function parseCase(array: unknown[]): ParsedColor {
  const body = array.slice(1);
  const elseColor = asString(body[body.length - 1]) ?? DEFAULT_LAYER_STYLE.fillColor;
  const rules: LayerStyle["vectorRules"] = [];
  for (let index = 0; index + 1 < body.length; index += 2) {
    const filter = body[index];
    const color = asString(body[index + 1]);
    if (color === null) continue;
    rules.push({
      id: `import-rule-${rules.length}`,
      label: "",
      filter: JSON.stringify(filter),
      color,
      isElse: false,
    });
  }
  rules.push({
    id: "import-rule-else",
    label: "",
    filter: "",
    color: elseColor,
    isElse: true,
  });
  return { mode: "rule-based", rules, color: elseColor };
}

/**
 * Whether a top-level layer filter uses the legacy property-name syntax, such
 * as `["==", "class", "park"]`. GeoLibre rules are MapLibre expressions, where
 * that property must instead be `["get", "class"]`.
 */
function isLegacyLayerFilter(filter: unknown[]): boolean {
  const operator = filter[0];
  // `none` has no expression counterpart, so it is legacy whatever it wraps.
  if (operator === "none") return true;
  if (operator === "all" || operator === "any") {
    return filter.slice(1).some((child) => {
      const array = asArray(child);
      return array !== null && isLegacyLayerFilter(array);
    });
  }
  if (operator === "!") {
    const child = asArray(filter[1]);
    return child !== null && isLegacyLayerFilter(child);
  }
  if (operator === "!has") return true;
  if (operator === "!in") return true;
  if (operator === "in") {
    // Modern `in` is exactly ["in", needle, haystack]. An expression-array
    // haystack is unambiguously modern even when the needle is a string.
    return filter.length !== 3 || (typeof filter[1] === "string" && !Array.isArray(filter[2]));
  }
  return (
    ["==", "!=", ">", ">=", "<", "<="].includes(String(operator)) && typeof filter[1] === "string"
  );
}

/** The spec default for `fill-color`, `line-color` and `circle-color`. Mirrored; a test guards it. */
export const SPEC_DEFAULT_COLOR = "#000000";

/**
 * What draws the feature instead of each colour, so that colour's default does not apply. The spec
 * says so for `line-pattern` (`line-color`'s `requires`); the other two on renderer behaviour.
 */
const COLOR_OVERRIDING_PAINT: Record<string, string[]> = {
  "fill-color": ["fill-pattern"],
  "line-color": ["line-pattern", "line-gradient"],
  "circle-color": [],
};

/**
 * Combine a stack of filtered, flat-color Mapbox layers into GeoLibre rules.
 * Mapbox draws later layers over earlier ones, so reverse the stack to preserve
 * that precedence in GeoLibre's first-match-wins rule evaluator. An off else
 * rule keeps features outside every source-layer filter hidden.
 */
function parseStackedLayerColors(
  layers: RawStyleLayer[],
  paintProperty: string,
): ParsedColor | null {
  if (layers.length < 2) return null;
  const entries = layers.map((layer) => {
    const paint = layer.paint ?? {};
    const rawColor = paint[paintProperty];
    return {
      id: asString(layer.id),
      filter: asArray(layer.filter),
      drawn: isDrawn(layer),
      // No colour named (absent or `null`) means the spec default, unless something else paints the
      // feature. A colour named as anything but a flat string still disqualifies the stack.
      color:
        rawColor == null
          ? (COLOR_OVERRIDING_PAINT[paintProperty] ?? []).some((key) => paint[key] != null)
            ? null
            : SPEC_DEFAULT_COLOR
          : asString(rawColor),
      minZoom: clampZoom(layer.minzoom),
      maxZoom: clampZoom(layer.maxzoom),
    };
  });
  if (
    entries.some(
      (entry) => !entry.filter || isLegacyLayerFilter(entry.filter) || entry.color === null,
    )
  ) {
    return null;
  }
  // Every class switched off describes no rules worth building: they would all be disabled, which
  // imports the layer blank while reporting success. It still describes a colour, so hand back the
  // bottom-most one as a flat renderer rather than nothing. Returning `null` here would drop the
  // spec default this loop already resolved, and a layer carrying a categorized or rule-based
  // renderer would keep it through an import that plainly replaces it.
  if (!entries.some((entry) => entry.drawn)) {
    return { mode: "single", color: entries[0].color! };
  }

  const rules: NonNullable<LayerStyle["vectorRules"]> = entries.reverse().map((entry, index) => ({
    id: `import-layer-${index}`,
    label: entry.id ?? "",
    filter: JSON.stringify(entry.filter),
    color: entry.color!,
    isElse: false,
    // The rule schema's own checkbox, which is what the style's author already set.
    ...(entry.drawn ? {} : { enabled: false }),
    ...(entry.minZoom === null ? {} : { minZoom: entry.minZoom }),
    ...(entry.maxZoom === null ? {} : { maxZoom: entry.maxZoom }),
  }));
  rules.push({
    id: "import-layer-else",
    label: "",
    filter: "",
    color: DEFAULT_LAYER_STYLE.fillColor,
    isElse: true,
    enabled: false,
  });
  return { mode: "rule-based", rules };
}

/**
 * Apply a parsed color renderer to the style patch. `single`/`expression` leave
 * the flat fallback in `fillColor`; the attribute-driven modes carry the
 * property, stops, or rules across.
 */
function applyColorRenderer(parsed: ParsedColor, patch: Partial<Omit<LayerStyle, "labels">>): void {
  if (parsed.mode) patch.vectorStyleMode = parsed.mode;
  if (parsed.color !== undefined) patch.fillColor = parsed.color;
  if (parsed.property !== undefined) patch.vectorStyleProperty = parsed.property;
  if (parsed.stops !== undefined) patch.vectorStyleStops = parsed.stops;
  if (parsed.expression !== undefined) {
    patch.vectorStyleExpression = parsed.expression;
  }
  if (parsed.rules !== undefined) patch.vectorRules = parsed.rules;
}

/** Recover the flat stroke color from a line-color paint value. */
function parseStrokeColor(value: unknown): string | null {
  const array = asArray(value);
  // Unwrap the simplestyle per-feature override the exporter wraps line/outline
  // colors in (`["coalesce", ["get","stroke"], base]`) when simpleStyleEnabled,
  // matching parseColorValue, so the flat stroke is still recovered.
  if (
    array &&
    array[0] === "coalesce" &&
    array.length === 3 &&
    getFeatureProperty(array[1]) !== null
  ) {
    return parseStrokeColor(array[2]);
  }
  const flat = asString(value);
  if (flat !== null) return flat;
  // The polygon-outline guard keeps the flat stroke in the polygon branch.
  if (array && array[0] === "case" && array.length === 4 && isPolygonGeometryTest(array[1])) {
    return asString(array[2]);
  }
  return null;
}

/** The proportional-size (graduated symbol) fields, if a size value encodes one. */
interface ParsedProportional {
  property: string;
  minValue: number;
  maxValue: number;
  minRadius: number;
  maxRadius: number;
}

/**
 * Detect the exporter's proportional-size expression
 * `["interpolate", ["linear"], ["to-number", ["get", p], minV], minV, minR,
 * maxV, maxR]` on a `circle-radius`/`line-width` value.
 */
function parseProportional(value: unknown): ParsedProportional | null {
  const array = asArray(value);
  if (!array || array[0] !== "interpolate") return null;
  const interpolation = asArray(array[1]);
  if (!interpolation || interpolation[0] !== "linear") return null;
  const property = wrappedProperty(array[2]);
  if (!property) return null;
  const body = array.slice(3);
  if (body.length !== 4) return null;
  const minValue = asFiniteNumber(body[0]);
  const minRadius = asFiniteNumber(body[1]);
  const maxValue = asFiniteNumber(body[2]);
  const maxRadius = asFiniteNumber(body[3]);
  if (minValue === null || minRadius === null || maxValue === null || maxRadius === null) {
    return null;
  }
  return { property, minValue, maxValue, minRadius, maxRadius };
}

function applyProportional(
  parsed: ParsedProportional,
  patch: Partial<Omit<LayerStyle, "labels">>,
): void {
  patch.proportionalSizeEnabled = true;
  patch.proportionalSizeProperty = parsed.property;
  patch.proportionalSizeMinValue = parsed.minValue;
  patch.proportionalSizeMaxValue = parsed.maxValue;
  patch.proportionalSizeMinRadius = parsed.minRadius;
  patch.proportionalSizeMaxRadius = parsed.maxRadius;
}

/**
 * Recover a `line-width` paint value: a plain number is a pixel width; the
 * exporter's zoom-driven `["interpolate", ["exponential", 2], ["zoom"], 0, w0,
 * 24, w24]` is a "map units" (meters) width, reversed via the zoom-0 stop.
 */
function parseLineWidth(
  value: unknown,
  patch: Partial<Omit<LayerStyle, "labels">>,
  warnings: string[],
): void {
  const flat = asLayerNumber(value, "stroke-width");
  if (flat !== null) {
    patch.strokeWidth = flat;
    patch.strokeWidthUnit = "pixels";
    return;
  }
  const proportional = parseProportional(value);
  if (proportional) {
    applyProportional(proportional, patch);
    return;
  }
  const array = asArray(value);
  if (array && array[0] === "interpolate") {
    const interpolation = asArray(array[1]);
    const input = asArray(array[2]);
    if (
      interpolation &&
      interpolation[0] === "exponential" &&
      input &&
      input[0] === "zoom" &&
      // The reverse only holds when the first stop is zoom 0 (as the exporter
      // emits); a different first stop is not a GeoLibre meters width.
      asFiniteNumber(array[3]) === 0
    ) {
      const widthAtZoom0 = asFiniteNumber(array[4]);
      if (widthAtZoom0 !== null) {
        patch.strokeWidth = widthAtZoom0 * mercatorMetersPerPixelAtZoom0();
        patch.strokeWidthUnit = "meters";
        return;
      }
    }
  }
  warnings.push(
    "A line width expression could not be read; the layer keeps its current stroke width.",
  );
}

/**
 * What a style says about one line paint property the layer style holds: a
 * value to import, a note when it cannot be imported, or `null` when the
 * property is unset (its spec default).
 */
type LinePaintRead<T> = { value: T } | { note: string } | null;

/** Whether a paint value is an expression (an array led by its operator name). */
function isExpression(value: unknown): boolean {
  return Array.isArray(value) && typeof value[0] === "string";
}

/**
 * Read a `line-opacity` into a stroke opacity. A flat number in [0, 1] is
 * taken as is; so is the exporter's simplestyle `stroke-opacity` lookup,
 * whose base is the stroke opacity (times the layer opacity the exporter
 * folds in as `["*", lookup, opacity]`, read like a flat export's folded
 * value). Other expressions and `{ stops }` functions vary, which one number
 * cannot hold; anything else is invalid.
 */
function readLineOpacity(given: unknown): LinePaintRead<number> {
  const raw = unwrapLiteral(given);
  if (raw == null) return null;
  const opacity =
    raw === given || !Array.isArray(raw) ? asLayerNumber(raw, "stroke-opacity", true) : null;
  if (opacity !== null) {
    return opacity >= 0 && opacity <= 1
      ? { value: opacity }
      : { note: UNREADABLE_LINE_OPACITY_NOTE };
  }
  // A simplestyle lookup scaled by something other than a number is malformed, not varying.
  const array = asArray(raw);
  if (array?.[0] === "*" && readSimpleStyleNumberLookup(array[1])) {
    return { note: UNREADABLE_LINE_OPACITY_NOTE };
  }
  // A `literal`'s array value is data, not an expression.
  return (raw === given && isExpression(raw)) || isStopsFunction(raw)
    ? { note: VARYING_LINE_OPACITY_NOTE }
    : { note: UNREADABLE_LINE_OPACITY_NOTE };
}

/**
 * Read a `line-dasharray` into a dash pattern: a list of non-negative lengths,
 * bare or wrapped in `literal`. Mapbox GL also accepts an expression here
 * (a zoom `step` between patterns), which one pattern cannot hold.
 */
function readLineDash(given: unknown): LinePaintRead<number[]> {
  if (given == null) return null;
  const literal = unwrapLiteral(given);
  if (Array.isArray(literal) && (literal !== given || !isExpression(literal))) {
    if (literal.length === 0) return { value: [] };
    return isStrokeDashPattern(literal)
      ? { value: [...literal] }
      : {
          note: "The line dash pattern is not a list of non-negative lengths and was not applied.",
        };
  }
  return isExpression(given) || isStopsFunction(given)
    ? {
        note: "The line dash pattern changes with zoom, which the layer style cannot hold; the lines keep their current dash pattern.",
      }
    : { note: "The line dash pattern is not a list of non-negative lengths and was not applied." };
}

/** Read a `line-blur` into a blur in pixels. */
function readLineBlur(given: unknown): LinePaintRead<number> {
  const raw = unwrapLiteral(given);
  if (raw == null) return null;
  const blur = asFiniteNumber(raw);
  if (blur !== null) {
    return blur >= 0 ? { value: blur } : { note: "The line blur is negative and was not applied." };
  }
  return isExpression(raw) || isStopsFunction(raw)
    ? {
        note: "The line blur varies by zoom or by feature, which the layer style cannot hold; the lines keep their current blur.",
      }
    : { note: "The line blur is not a valid number and was not applied." };
}

/**
 * Apply one line paint property to the patch from the layer the import reads
 * (`own`), resetting it to `unset` when that layer leaves it at the spec
 * default, and return the note to report, if any. `stack` holds the same
 * property read from every class of a stack combined into rules. The imported
 * layer's own note (a varying or unreadable value) is reported as is; when
 * that layer's value applied or reset, classes that disagree with it, a class
 * with an unreadable value included, get `mixedNote`, which says whose value
 * was used. A class's own note would claim the layer kept its value, which is
 * not what happened.
 */
function applyLinePaint<T>(
  own: LinePaintRead<T>,
  stack: LinePaintRead<T>[],
  unset: T,
  mixedNote: string,
  apply: (value: T) => void,
): string | null {
  if (own === null) apply(unset);
  else if ("value" in own) apply(own.value);
  // The imported layer's own note says what happened to the value. When that
  // layer's value applied, a class with a note of its own (or another value)
  // still differs from it, which the mixed note describes.
  if (own !== null && "note" in own) return own.note;
  const values = new Set(
    stack.map((read) =>
      read !== null && "note" in read
        ? `note:${read.note}`
        : JSON.stringify(read === null ? unset : read.value),
    ),
  );
  return values.size > 1 ? mixedNote : null;
}

/** The note for a `line-opacity` that is not a number in [0, 1], an expression or a stops function. */
const UNREADABLE_LINE_OPACITY_NOTE =
  "The line opacity is not a valid number between 0 and 1 and was not applied; the lines keep their current stroke opacity.";

/** The note for a `line-opacity` the layer style cannot hold as one number. */
const VARYING_LINE_OPACITY_NOTE =
  "The line opacity varies by zoom or by feature, which the layer style cannot hold; the lines keep their current stroke opacity.";

/**
 * Report the `line` paint properties a GeoLibre layer style cannot hold, so
 * that, as {@link MapboxStyleImportResult.warnings} promises, none is dropped
 * silently. Opacity, dash pattern and blur are read separately
 * ({@link readLineOpacity}, {@link readLineDash}, {@link readLineBlur}).
 * Values at their spec default are not reported. Only paint is checked: layout
 * properties such as `line-cap` and `line-join` are left to a separate change.
 * Each note goes through `report` keyed by its paint property.
 */
function warnUnsupportedLinePaint(
  paint: Record<string, unknown>,
  report: (property: string, message: string) => void,
): void {
  const gap = asFiniteNumber(unwrapLiteral(paint["line-gap-width"]));
  if (paint["line-gap-width"] != null && gap !== 0) {
    report(
      "line-gap-width",
      "The line gap width (a casing around a gap) cannot be represented; the lines import as single strokes.",
    );
  }
  const offset = asFiniteNumber(unwrapLiteral(paint["line-offset"]));
  if (paint["line-offset"] != null && offset !== 0) {
    report(
      "line-offset",
      "The line offset cannot be represented; the lines import centered on the geometry.",
    );
  }
  const translate = asArray(unwrapLiteral(paint["line-translate"]));
  const untranslated =
    translate?.length === 2 && translate.every((component) => asFiniteNumber(component) === 0);
  if (paint["line-translate"] != null && !untranslated) {
    report(
      "line-translate",
      "The line translation cannot be represented; the lines import in place on the geometry.",
    );
  }
  if (paint["line-pattern"] != null) {
    report(
      "line-pattern",
      "The line pattern image cannot be represented; the lines import as a flat color.",
    );
  }
  if (paint["line-gradient"] != null) {
    report(
      "line-gradient",
      "The line gradient cannot be represented; the lines import with a single flat color.",
    );
  }
}

/** Whether a value is a legacy `{ stops: [...] }` style function. */
function isStopsFunction(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { stops?: unknown }).stops)
  );
}

/** A `["literal", value]` wrapper's value, or the value itself. */
function unwrapLiteral(value: unknown): unknown {
  const array = asArray(value);
  return array && array.length === 2 && array[0] === "literal" ? array[1] : value;
}

/**
 * Recover the extrusion height config from a `fill-extrusion-height` value. The
 * exporter emits `["*", ["to-number", ["get", p], 0], scale]` (property +
 * scale) in the common case, or an arbitrary advanced expression; reverse each.
 * A flat number (e.g. the `0` emitted when no property is set) leaves the
 * defaults untouched.
 */
function parseExtrusionHeight(
  value: unknown,
  patch: Partial<Omit<LayerStyle, "labels">>,
  warnings: string[],
): void {
  const array = asArray(value);
  if (!array) {
    // GeoLibre has no constant-height field (height is attribute-driven), so a
    // flat non-zero height cannot be represented; warn rather than drop silently.
    const flat = asFiniteNumber(value);
    if (flat !== null && flat !== 0) {
      warnings.push(
        "A constant extrusion height could not be represented; the layer keeps its current height.",
      );
    }
    return;
  }
  if (array[0] === "*" && array.length === 3) {
    const property = wrappedProperty(array[1]);
    const scale = asFiniteNumber(array[2]);
    if (property && scale !== null) {
      patch.extrusionHeightProperty = property;
      patch.extrusionHeightScale = scale;
      return;
    }
  }
  // Any other expression round-trips through the advanced height expression.
  patch.extrusionAdvancedStyleEnabled = true;
  patch.extrusionHeightExpression = JSON.stringify(value);
}

/**
 * Recover the extrusion base config from a `fill-extrusion-base` value, the
 * inverse of `extrusionBaseValue`: a flat number is the base; exactly the
 * exporter's `["*", ["to-number", ["get", p], 0], scale]`, optionally wrapped
 * in `["+", …, offset]`, is the base property, scale and offset; any other
 * expression round-trips through the advanced base expression. Each branch
 * clears the base settings it does not use, so a layer's previous base
 * property or expression cannot outrank the imported base.
 */
function parseExtrusionBase(value: unknown, patch: Partial<Omit<LayerStyle, "labels">>): void {
  const flat = asFiniteNumber(value);
  if (flat !== null) {
    patch.extrusionBase = flat;
    patch.extrusionBaseProperty = "";
    patch.extrusionBaseExpression = "";
    return;
  }
  const array = asArray(value);
  if (!array) return;
  let scaled: unknown = array;
  let offset = 0;
  if (array[0] === "+" && array.length === 3) {
    const addend = asFiniteNumber(array[2]);
    if (addend !== null) {
      scaled = array[1];
      offset = addend;
    }
  }
  const property = exporterBaseProperty(scaled);
  if (property) {
    patch.extrusionBase = offset;
    patch.extrusionBaseProperty = property.name;
    patch.extrusionBaseScale = property.scale;
    patch.extrusionBaseExpression = "";
    return;
  }
  if (!patch.extrusionAdvancedStyleEnabled) {
    // Turning advanced mode on would wake height and colour expressions the
    // layer kept while it was off; the imported style did not ask for them.
    patch.extrusionHeightExpression ??= "";
    patch.extrusionColorExpression ??= "";
  }
  patch.extrusionAdvancedStyleEnabled = true;
  patch.extrusionBaseProperty = "";
  patch.extrusionBaseExpression = JSON.stringify(value);
}

/**
 * The property and scale of exactly the exporter's base shape,
 * `["*", ["to-number", ["get", p], 0], scale]`, or null for anything else (a
 * different fallback, an object-qualified `get`), which must stay an
 * expression to keep its meaning.
 */
function exporterBaseProperty(value: unknown): { name: string; scale: number } | null {
  const product = asArray(value);
  if (!product || product[0] !== "*" || product.length !== 3) return null;
  const toNumber = asArray(product[1]);
  if (!toNumber || toNumber[0] !== "to-number" || toNumber.length !== 3 || toNumber[2] !== 0) {
    return null;
  }
  const get = asArray(toNumber[1]);
  if (!get || get[0] !== "get" || get.length !== 2 || typeof get[1] !== "string" || !get[1]) {
    return null;
  }
  const scale = asFiniteNumber(product[2]);
  return scale === null ? null : { name: get[1], scale };
}

/**
 * The floor height a `fill-extrusion-height` encodes relative to its
 * `fill-extrusion-base`, the inverse of `extrusionHeightValue` with a floor
 * height: `["+", ["max", 0, base], n]` for a data-driven base, or a constant
 * roof above a constant (or absent) base. Null when the height is not of
 * that form, so it is read as a roof altitude instead.
 */
function floorHeightOf(height: unknown, base: unknown): number | null {
  const constantRoof = asFiniteNumber(height);
  if (constantRoof !== null) {
    const constantBase = base === undefined ? 0 : asFiniteNumber(base);
    if (constantBase === null) return null;
    const floor = constantRoof - Math.max(0, constantBase);
    return floor > 0 ? floor : null;
  }
  const sum = asArray(height);
  if (!sum || sum[0] !== "+" || sum.length !== 3) return null;
  const floor = asFiniteNumber(sum[2]);
  const clamped = asArray(sum[1]);
  if (floor === null || floor <= 0 || !clamped || clamped.length !== 3) return null;
  if (clamped[0] !== "max" || clamped[1] !== 0) return null;
  return JSON.stringify(clamped[2]) === JSON.stringify(base) ? floor : null;
}

function clampZoom(value: unknown): number | null {
  const number = asFiniteNumber(value);
  if (number === null) return null;
  return Math.min(MAX_LAYER_ZOOM, Math.max(MIN_LAYER_ZOOM, number));
}

/** Apply a render layer's `minzoom`/`maxzoom` to the patch's zoom window. */
function applyZoomRange(layer: RawStyleLayer, patch: Partial<Omit<LayerStyle, "labels">>): void {
  const min = clampZoom(layer.minzoom);
  const max = clampZoom(layer.maxzoom);
  // Normalize so a malformed style with minzoom > maxzoom does not import an
  // inverted window that hides the layer, matching the exporter's zoomRange().
  if (min !== null && max !== null) {
    patch.minZoom = Math.min(min, max);
    patch.maxZoom = Math.max(min, max);
    return;
  }
  if (min !== null) patch.minZoom = min;
  if (max !== null) patch.maxZoom = max;
}

/** Keep the outer layer window wide enough for every recovered stacked rule. */
function applyStackedZoomRange(
  layers: RawStyleLayer[],
  patch: Partial<Omit<LayerStyle, "labels">>,
): void {
  // Fold only the classes that draw. A hidden class spanning z0-22 beside a visible z4-12 one would
  // otherwise widen the layer to a range nothing is painted over. Every caller is already guarded by
  // the stack having applied, and a stack with no drawn class does not apply, so the fall back to
  // `layers` is unreachable today. It stays because `Math.min()` of nothing is `Infinity`.
  const drawn = layers.filter(isDrawn);
  const ranges = (drawn.length > 0 ? drawn : layers).map((layer) => {
    const rawMin = clampZoom(layer.minzoom);
    const rawMax = clampZoom(layer.maxzoom);
    if (rawMin !== null && rawMax !== null) {
      return { min: Math.min(rawMin, rawMax), max: Math.max(rawMin, rawMax) };
    }
    return { min: rawMin ?? MIN_LAYER_ZOOM, max: rawMax ?? MAX_LAYER_ZOOM };
  });
  patch.minZoom = Math.min(...ranges.map((range) => range.min));
  patch.maxZoom = Math.max(...ranges.map((range) => range.max));
}

/** Build the label patch from a `symbol` layer's layout/paint. */
function parseLabelLayer(layer: RawStyleLayer, warnings: string[]): Partial<LabelStyle> {
  const layout = layer.layout ?? {};
  const paint = layer.paint ?? {};
  const labels: Partial<LabelStyle> = { enabled: true };

  const textField = layout["text-field"];
  const field = wrappedProperty(textField);
  if (field) {
    labels.field = field;
    labels.expression = "";
  } else if (Array.isArray(textField)) {
    labels.expression = JSON.stringify(textField);
  } else if (typeof textField === "string") {
    // A Mapbox token string like "{name}" maps to a single attribute field.
    // A literal or multi-token string ("{a} ({b})") has no GeoLibre equivalent,
    // so leave the field unset and fall through to the "no text field" warning
    // rather than storing a non-expression that would fail JSON.parse later.
    const token = textField.trim().match(/^\{([^{}]+)\}$/);
    if (token) {
      labels.field = token[1];
      labels.expression = "";
    }
  }

  const size = asFiniteNumber(layout["text-size"]);
  if (size !== null) labels.size = size;

  // MapLibre offers "line" and "line-center"; both are line placement here.
  const placement = layout["symbol-placement"];
  labels.placement = placement === "line" || placement === "line-center" ? "line" : "point";

  if (typeof layout["text-allow-overlap"] === "boolean") {
    labels.allowOverlap = layout["text-allow-overlap"];
  }
  const anchor = asString(layout["text-anchor"]);
  // Only accept anchors GeoLibre supports; an unknown value keeps the base.
  if (anchor && VALID_LABEL_ANCHORS.has(anchor)) {
    labels.anchor = anchor as LabelStyle["anchor"];
  }

  const offset = asArray(layout["text-offset"]);
  if (offset) {
    const offsetX = asFiniteNumber(offset[0]);
    const offsetY = asFiniteNumber(offset[1]);
    if (offsetX !== null) labels.offsetX = offsetX;
    if (offsetY !== null) labels.offsetY = offsetY;
  }
  const rotation = asFiniteNumber(layout["text-rotate"]);
  if (rotation !== null) labels.rotation = rotation;
  const maxWidth = asFiniteNumber(layout["text-max-width"]);
  if (maxWidth !== null) labels.maxWidth = maxWidth;
  const transform = asString(layout["text-transform"]);
  if (transform === "uppercase" || transform === "lowercase" || transform === "none") {
    labels.transform = transform;
  }

  const color = asString(paint["text-color"]);
  if (color) labels.color = color;
  const haloColor = asString(paint["text-halo-color"]);
  if (haloColor) labels.haloColor = haloColor;
  const haloWidth = asFiniteNumber(paint["text-halo-width"]);
  if (haloWidth !== null) labels.haloWidth = haloWidth;

  const min = clampZoom(layer.minzoom);
  const max = clampZoom(layer.maxzoom);
  if (min !== null) labels.minZoom = min;
  if (max !== null) labels.maxZoom = max;

  if (labels.field === undefined && labels.expression === undefined) {
    warnings.push(
      "The label layer had no text field; labels were enabled but you may need to pick a field.",
    );
  }
  return labels;
}

/**
 * Parse a Mapbox GL / MapLibre style document into a GeoLibre symbology patch.
 * Reverses what {@link buildMapboxStyle} produces (fill/line/circle/heatmap/
 * fill-extrusion render layers, categorized/graduated/rule-based/expression
 * color renderers, proportional and "map units" sizing, and labels) so a style
 * exported from GeoLibre round-trips, and a hand-written or third-party style
 * imports as far as its paint maps onto GeoLibre's model. Anything that cannot
 * be represented is reported in {@link MapboxStyleImportResult.warnings} rather
 * than dropped silently.
 *
 * When several render layers share a color renderer (a mixed-geometry export),
 * the geometry whose baked fallback color matches GeoLibre's field wins: a
 * polygon `fill` first, then a `circle` (its fallback is `fillColor`), then a
 * `line` (whose fallback is `strokeColor`, recovered separately).
 *
 * Note: the exporter folds the layer's opacity into the paint opacity, and a
 * Mapbox style has no separate layer-opacity field, so the recovered
 * `fillOpacity`/`extrusionOpacity` reproduce the same rendered opacity with the
 * layer at full opacity. Re-importing a style from a layer whose opacity was not
 * 1 collapses the two into one value (the visual result is unchanged).
 *
 * @param input Parsed style JSON (an object with a `layers` array).
 * @returns The recovered {@link LayerStyle} patch, label patch, and warnings.
 */
export function parseMapboxStyle(input: unknown): MapboxStyleImportResult {
  const warnings: string[] = [];
  const patch: Partial<Omit<LayerStyle, "labels">> = {};
  let labels: Partial<LabelStyle> | null = null;
  let matchedLayerCount = 0;

  const root = input as { layers?: unknown } | null;
  const rawLayers = asArray(root?.layers);
  if (!rawLayers) {
    warnings.push("That is not a Mapbox GL style (no `layers` array); nothing was imported.");
    return { style: patch, labels, warnings, matchedLayerCount: 0 };
  }

  const layers = rawLayers.filter(
    (layer): layer is RawStyleLayer => typeof layer === "object" && layer !== null,
  );
  const byType = (type: string) => layers.filter((layer) => layer.type === type);
  // The single-layer fallback used to take document order, so a hidden layer beat a drawn one
  // sitting right below it. Prefer a drawn layer, and keep document order among equals.
  const firstOfType = (type: string): RawStyleLayer | undefined => {
    const ofType = byType(type);
    return ofType.find(isDrawn) ?? ofType[0];
  };

  // A color renderer (categorized/graduated/rule-based/expression) is shared by
  // every geometry in an exported style, so read it once from the highest-
  // priority geometry present and let the others contribute only their
  // stroke/radius. Track whether the color mode has been claimed.
  let colorClaimed = false;

  const stackedFill = parseStackedLayerColors(byType("fill"), "fill-color");
  const stackedLine = parseStackedLayerColors(byType("line"), "line-color");
  const stackedCircle = parseStackedLayerColors(byType("circle"), "circle-color");
  // A stack whose classes are all hidden comes back as a flat colour rather than rules. It is still
  // one layer's worth of symbology, so it must not be counted or reported as a combined stack.
  const builtRules = (parsed: ParsedColor | null): boolean => Boolean(parsed?.rules);
  const appliedStackTypes = new Set<string>();

  const rawExtrusion = firstOfType("fill-extrusion");
  const rawFill = firstOfType("fill");
  const rawLine = firstOfType("line");
  const rawCircle = firstOfType("circle");
  const rawHeatmap = firstOfType("heatmap");

  // One layer's symbology reaches several GeoLibre settings, and the render types compete for all of
  // them: the colour renderer is claimed once, stroke comes from whichever of line, fill outline or
  // circle stroke speaks last, and so on down to opacity and width. Rather than guard each of those
  // in turn, a hidden layer stops being a candidate at all while any drawn layer can speak. When
  // every candidate is hidden nothing stands aside, so a hidden-only style imports as it does today.
  //
  // This is deliberately one decision for the whole style rather than one per contest. A hidden
  // heatmap beside a drawn fill is dropped even though no other layer claims the point renderer,
  // because the question being answered is "did the author leave this layer on", not "is another
  // layer fighting for this exact field". Per-contest gating would import a layer the author
  // switched off whenever nothing else happened to want the same setting, which is the behaviour
  // this is here to remove. Nothing is lost quietly: every type dropped this way is reported below.
  const rawSymbol = firstOfType("symbol");
  const someoneIsDrawn = [rawExtrusion, rawFill, rawLine, rawCircle, rawHeatmap, rawSymbol].some(
    (candidate) => candidate !== undefined && isDrawn(candidate),
  );
  const speaking = (candidate: RawStyleLayer | undefined): RawStyleLayer | undefined =>
    candidate !== undefined && !isDrawn(candidate) && someoneIsDrawn ? undefined : candidate;

  const extrusion = speaking(rawExtrusion);
  const fill = speaking(rawFill);
  const line = speaking(rawLine);
  const circle = speaking(rawCircle);
  const heatmap = speaking(rawHeatmap);
  // A symbol layer goes through the same gate as the rest. The exporter stamps the layer's own
  // `visible` flag onto every layer it emits, so re-importing an export taken from a hidden layer
  // must not switch the labels off. That case is a style with nothing drawn anywhere, where nothing
  // stands aside and the symbol still speaks. A style whose symbol alone is switched off, beside
  // drawn paint, is an author turning labels off, and it is read that way.
  const symbol = speaking(rawSymbol);

  // A drawn fill beats a hidden extrusion, which would otherwise extrude the layer and drop the
  // fill's own colour on the floor. `speaking` has already settled that: a hidden extrusion is not a
  // candidate here while the fill draws.
  if (extrusion) {
    matchedLayerCount += 1;
    patch.extrusionEnabled = true;
    const paint = extrusion.paint ?? {};
    const color = parseColorValue(paint["fill-extrusion-color"], warnings);
    if (color.mode && color.mode !== "single") {
      applyColorRenderer(color, patch);
      // extrusionColorValue() uses extrusionColor as the renderer's fallback, so
      // route the recovered fallback there too (not just fillColor) or an
      // extruded categorized/rule layer keeps its old fallback after import.
      if (color.color !== undefined) patch.extrusionColor = color.color;
      colorClaimed = true;
    } else if (color.color) {
      patch.extrusionColor = color.color;
      // Same reason the line branch says so for its flat colour: without a mode the layer keeps
      // whatever categorized or rule-based renderer it already had, and a style describing one
      // extrusion colour imports as a no-op over it. The renderer is not claimed, though: a flat
      // extrusion colour writes only `extrusionColor`, so a circle drawn beside it still has to
      // supply `fillColor`, as it did before the mode was set here.
      patch.vectorStyleMode = "single";
    }
    const opacity = asFiniteNumber(paint["fill-extrusion-opacity"]);
    if (opacity !== null) patch.extrusionOpacity = opacity;
    const floorHeight = floorHeightOf(paint["fill-extrusion-height"], paint["fill-extrusion-base"]);
    if (floorHeight !== null) {
      patch.extrusionFloorHeight = floorHeight;
    } else {
      // Like the base below, a floor height the layer kept does not survive an
      // imported extrusion that describes its height differently, or not at all.
      patch.extrusionFloorHeight = 0;
      if (paint["fill-extrusion-height"] !== undefined) {
        parseExtrusionHeight(paint["fill-extrusion-height"], patch, warnings);
      }
    }
    if (paint["fill-extrusion-base"] !== undefined) {
      parseExtrusionBase(paint["fill-extrusion-base"], patch);
    } else {
      // No base in the imported style means Mapbox's default of 0: drop a base
      // property or expression the layer kept, so it stops stacking from it.
      patch.extrusionBaseProperty = "";
      patch.extrusionBaseExpression = "";
      // The floor height was measured from that 0 base, so the layer's own
      // flat base must not shift the roof either.
      if (floorHeight !== null) parseExtrusionBase(0, patch);
    }
    applyZoomRange(extrusion, patch);
  } else if (fill) {
    Object.assign(patch, readQueryStyleFillPattern(fill.metadata, warnings));
    matchedLayerCount += builtRules(stackedFill) ? byType("fill").length : 1;
    if (builtRules(stackedFill)) appliedStackTypes.add("fill");
    patch.extrusionEnabled = false;
    const paint = fill.paint ?? {};
    const fillColor = stackedFill ?? parseColorValue(paint["fill-color"], warnings);
    applyColorRenderer(fillColor, patch);
    // Only claim the shared renderer when fill-color actually yielded one, so a
    // fill layer with a missing/unparseable color does not block a later
    // line/circle layer from contributing the color.
    if (fillColor.mode) colorClaimed = true;
    const opacity = paint["fill-opacity"];
    const flatOpacity = asLayerNumber(opacity, "fill-opacity", true);
    if (flatOpacity !== null && flatOpacity >= 0 && flatOpacity <= 1) {
      patch.fillOpacity = flatOpacity;
    } else if (flatOpacity !== null) {
      warnings.push(
        "The fill opacity is not between 0 and 1 and was not applied; the layer keeps its current fill opacity.",
      );
    } else if (opacity !== undefined) {
      warnings.push("The fill opacity is data-driven; the layer keeps its current fill opacity.");
    }
    const outline = parseStrokeColor(paint["fill-outline-color"]);
    if (outline) patch.strokeColor = outline;
    if (builtRules(stackedFill)) applyStackedZoomRange(byType("fill"), patch);
    else applyZoomRange(fill, patch);
  }

  if (line) {
    matchedLayerCount += 1;
    const paint = line.paint ?? {};
    const stroke = parseStrokeColor(paint["line-color"]);
    if (stroke) patch.strokeColor = stroke;
    // Defer the color-renderer claim to the circle layer when one is present:
    // line-color's baked fallback is strokeColor, but applyColorRenderer routes
    // a fallback into fillColor, which is the point (circle) fallback. Letting a
    // point+line export's circle claim the renderer keeps fillColor correct; a
    // line-only layer still claims here (its fillColor is not rendered anyway).
    if (!colorClaimed && !circle) {
      const color = stackedLine ?? parseColorValue(paint["line-color"], warnings);
      if (color.mode && color.mode !== "single") {
        if (builtRules(stackedLine)) {
          appliedStackTypes.add("line");
          matchedLayerCount += byType("line").length - 1;
        }
        // Take the renderer (mode/property/stops/rules), but not the fallback
        // color: line-color's baked fallback is strokeColor (already recovered
        // above), whereas applyColorRenderer would route it into fillColor.
        applyColorRenderer({ ...color, color: undefined }, patch);
        colorClaimed = true;
      } else if (color.mode === "single") {
        // A flat line colour still owns the renderer, and saying so is the whole point: without it
        // the layer keeps whatever categorized or rule-based renderer it already had, and the
        // import reads as a no-op over a style that plainly describes one colour. The fallback
        // colour itself still stays out of `fillColor`, for the reason above.
        patch.vectorStyleMode = "single";
        colorClaimed = true;
      }
    }
    if (paint["line-width"] !== undefined) {
      parseLineWidth(paint["line-width"], patch, warnings);
    }
    // Check the line layers this import reads: every drawn class of a stack it
    // combined into rules, otherwise the one `line` above (which is also what
    // a hidden-only style imports). Notes are keyed by paint property, so each
    // dropped property is named once however many classes set it. Opacity,
    // dash and blur come from `line`, like the width; a stack whose classes
    // disagree on one of them says so.
    const stacked = appliedStackTypes.has("line");
    const importedLines = stacked ? byType("line").filter(isDrawn) : [line];
    const stackPaint = (property: string) =>
      stacked ? importedLines.map((lineLayer) => (lineLayer.paint ?? {})[property]) : [];
    const lineNotes = new Map<string, string>();
    const note = (property: string, message: string | null) => {
      if (message && !lineNotes.has(property)) lineNotes.set(property, message);
    };
    note(
      "line-opacity",
      applyLinePaint(
        readLineOpacity(paint["line-opacity"]),
        stackPaint("line-opacity").map(readLineOpacity),
        1,
        "The stacked line layers use different opacities, which the layer style cannot hold; the lines import at the bottom-most layer's opacity.",
        (strokeOpacity) => (patch.strokeOpacity = strokeOpacity),
      ),
    );
    note(
      "line-dasharray",
      applyLinePaint(
        readLineDash(paint["line-dasharray"]),
        stackPaint("line-dasharray").map(readLineDash),
        [],
        "The stacked line layers use different dash patterns, which the layer style cannot hold; the lines import with the bottom-most layer's pattern.",
        (strokeDash) => (patch.strokeDash = strokeDash),
      ),
    );
    note(
      "line-blur",
      applyLinePaint(
        readLineBlur(paint["line-blur"]),
        stackPaint("line-blur").map(readLineBlur),
        0,
        "The stacked line layers use different blurs, which the layer style cannot hold; the lines import with the bottom-most layer's blur.",
        (strokeBlur) => (patch.strokeBlur = strokeBlur),
      ),
    );
    for (const lineLayer of importedLines) {
      warnUnsupportedLinePaint(lineLayer.paint ?? {}, note);
    }
    warnings.push(...lineNotes.values());
    if (appliedStackTypes.has("line")) applyStackedZoomRange(byType("line"), patch);
    else applyZoomRange(line, patch);
  }

  if (circle) {
    matchedLayerCount += 1;
    patch.pointRenderer = "single";
    const paint = circle.paint ?? {};
    if (!colorClaimed) {
      applyColorRenderer(stackedCircle ?? parseColorValue(paint["circle-color"], warnings), patch);
      if (builtRules(stackedCircle)) {
        appliedStackTypes.add("circle");
        matchedLayerCount += byType("circle").length - 1;
      }
      colorClaimed = true;
    }
    const radius = paint["circle-radius"];
    const flatRadius = asFiniteNumber(radius);
    if (flatRadius !== null) {
      patch.circleRadius = flatRadius;
    } else {
      const proportional = parseProportional(radius);
      if (proportional) {
        applyProportional(proportional, patch);
      } else {
        warnUnreadableNumber(radius, "circle radius", warnings);
      }
    }
    // circlePaint writes the layer's fillOpacity into circle-opacity, so a
    // point-only export (no fill layer) recovers its opacity here.
    const opacity = paint["circle-opacity"];
    const flatOpacity = asLayerNumber(opacity, "marker-opacity", true);
    if (flatOpacity !== null && flatOpacity >= 0 && flatOpacity <= 1) {
      patch.fillOpacity = flatOpacity;
    } else if (flatOpacity !== null) {
      warnings.push(
        "The circle opacity is not between 0 and 1 and was not applied; the layer keeps its current fill opacity.",
      );
    } else if (opacity !== undefined) {
      warnings.push("The circle opacity is data-driven; the layer keeps its current fill opacity.");
    }
    const strokeColor = asString(paint["circle-stroke-color"]);
    if (strokeColor) patch.strokeColor = strokeColor;
    const strokeWidth = asFiniteNumber(paint["circle-stroke-width"]);
    if (strokeWidth !== null) {
      patch.strokeWidth = strokeWidth;
      // circle-stroke-width is always literal pixels, so reset the shared unit in
      // case a line layer in the same style set it to "meters".
      patch.strokeWidthUnit = "pixels";
    } else {
      warnUnreadableNumber(paint["circle-stroke-width"], "point stroke width", warnings);
    }
    // A line layer, when there is one, already set the shared stroke opacity;
    // a point outline that asks for another one cannot have it.
    if (line) {
      const pointStrokeOpacity = paint["circle-stroke-opacity"];
      const readPoint =
        pointStrokeOpacity === undefined
          ? 1
          : asLayerNumber(unwrapLiteral(pointStrokeOpacity), "stroke-opacity", true);
      if (readPoint === null || readPoint < 0 || readPoint > 1) {
        warnings.push(
          "The point outline opacity could not be read as one number between 0 and 1; the point outlines import at the line opacity.",
        );
      } else if (patch.strokeOpacity !== undefined && readPoint !== patch.strokeOpacity) {
        warnings.push(
          "The point outlines use a different opacity from the lines, which the layer style cannot hold; both import at the line opacity.",
        );
      }
    } else {
      const strokeOpacity = paint["circle-stroke-opacity"];
      const flatStrokeOpacity = asLayerNumber(unwrapLiteral(strokeOpacity), "stroke-opacity", true);
      if (strokeOpacity === undefined) patch.strokeOpacity = 1;
      else if (flatStrokeOpacity !== null && flatStrokeOpacity >= 0 && flatStrokeOpacity <= 1) {
        patch.strokeOpacity = flatStrokeOpacity;
      } else {
        warnings.push(
          "The point stroke opacity could not be read as one number between 0 and 1; the layer keeps its current stroke opacity.",
        );
      }
    }
    if (appliedStackTypes.has("circle")) applyStackedZoomRange(byType("circle"), patch);
    else applyZoomRange(circle, patch);
  }

  // GeoLibre has one point renderer, so circle and heatmap contest it. A drawn circle beats a
  // hidden heatmap, which `speaking` has already removed from the running.
  if (heatmap) {
    matchedLayerCount += 1;
    // A style with both (e.g. split by zoom) collapses to the heatmap; flag the loss.
    if (circle) {
      warnings.push("The style has both circle and heatmap point layers; imported as a heatmap.");
    }
    patch.pointRenderer = "heatmap";
    const paint = heatmap.paint ?? {};
    const radius = asFiniteNumber(paint["heatmap-radius"]);
    if (radius !== null) patch.heatmapRadius = radius;
    else warnUnreadableNumber(paint["heatmap-radius"], "heatmap radius", warnings);
    const intensity = asFiniteNumber(paint["heatmap-intensity"]);
    if (intensity !== null) patch.heatmapIntensity = intensity;
    else warnUnreadableNumber(paint["heatmap-intensity"], "heatmap intensity", warnings);
    const colorRamp = heatmapRampName(paint["heatmap-color"]);
    if (colorRamp !== null) patch.heatmapColorRamp = colorRamp;
    else if (paint["heatmap-color"] !== undefined) {
      warnings.push("The heatmap color expression is not a built-in GeoLibre color ramp.");
    }
    const sources = (root as { sources?: Record<string, { data?: unknown }> }).sources;
    const sourceId = (heatmap as { source?: unknown }).source;
    const sourceData = typeof sourceId === "string" ? sources?.[sourceId]?.data : undefined;
    const weightProperty = heatmapWeightProperty(paint["heatmap-weight"], (property) =>
      heatmapWeightMax(
        { ...DEFAULT_LAYER_STYLE, heatmapWeightProperty: property },
        typeof sourceData === "object" && sourceData !== null
          ? (sourceData as Parameters<typeof heatmapWeightMax>[1])
          : undefined,
      ),
    );
    if (weightProperty !== null) patch.heatmapWeightProperty = weightProperty;
    else {
      warnings.push("The heatmap weight expression is not a single GeoLibre attribute field.");
    }
    applyZoomRange(heatmap, patch);
  }

  if (symbol) {
    matchedLayerCount += 1;
    labels = parseLabelLayer(symbol, warnings);
  }

  // Filtered flat-color stacks can be represented exactly as rules only when
  // that geometry actually claims the shared renderer. Flag every other stack.
  const speakingByType: Record<string, RawStyleLayer | undefined> = {
    fill,
    "fill-extrusion": extrusion,
    line,
    circle,
    heatmap,
    // The entry still has to be here even though `symbol` already went through the same `speaking`
    // gate as the rest above: the loop below reads a missing key as "this type stands aside" and
    // would report every symbol layer as hidden.
    symbol,
  };
  for (const type of ["fill", "fill-extrusion", "line", "circle", "heatmap", "symbol"]) {
    const count = byType(type).length;
    if (count === 0) continue;
    // Every layer of this type stands aside, so none of them was imported. This is reported for a
    // lone layer too: one hidden extrusion beside a drawn fill is dropped just as silently as five
    // are, and the reader has no other way to learn the style's extrusion went unread.
    const representative = speakingByType[type];
    if (representative === undefined) {
      warnings.push(
        count > 1
          ? `The style's ${type} layers are all hidden; none was imported.`
          : `The style's ${type} layer is hidden; it was not imported.`,
      );
      continue;
    }
    if (count < 2) continue;
    if (appliedStackTypes.has(type)) {
      // A stack only applies when at least one class is drawn, so the representative is drawn.
      warnings.push(
        `The style's multiple ${type} layers were combined as rules; paint properties other than color come from the bottom-most drawn layer.`,
      );
    } else {
      // With nothing drawn anywhere in the style, a hidden layer still speaks (nothing stands
      // aside), so the representative is not necessarily drawn.
      warnings.push(
        isDrawn(representative)
          ? `The style has multiple ${type} layers; only the bottom-most drawn layer was imported.`
          : `The style has multiple ${type} layers, all hidden; only the bottom-most one was imported.`,
      );
    }
  }

  if (matchedLayerCount === 0) {
    warnings.push(
      "No fill, line, circle, heatmap, or label layers were found; nothing was imported.",
    );
  }

  detectHiddenElse(patch, [extrusion, fill, line, circle]);

  // The exporter only writes per-feature simplestyle lookups for a layer with
  // `simpleStyleEnabled`, and they only apply on a layer that has it, so carry
  // the flag over. It is never switched off here: a style without lookups says
  // nothing about the target layer's own data, which may still carry them.
  // The layers read are the ones chosen above plus every drawn class of a
  // stack combined into rules.
  const readLayers = [
    ...[extrusion, fill, line, circle].filter((layer) => layer !== undefined),
    ...[...appliedStackTypes].flatMap((type) => byType(type).filter(isDrawn)),
  ];
  // Only the paint the exporter writes lookups into, and the import reads,
  // counts: a lookup elsewhere (in `line-blur`, say) is dropped with its
  // property, and must not switch on per-feature colours the style never set.
  const readsSimpleStyle = (layer: RawStyleLayer) =>
    SIMPLE_STYLE_PAINT.some((property) =>
      readsSimpleStyleProperties((layer.paint ?? {})[property]),
    );
  if (readLayers.some(readsSimpleStyle)) patch.simpleStyleEnabled = true;

  return { style: patch, labels, warnings, matchedLayerCount };
}

/**
 * Recover the hide-unmatched state of a rule-based export: with the else rule
 * switched off the exporter folds `["any", filter1, …]` (the rule visibility
 * filter) into each render layer's filter. When a render layer carries an
 * `["all", …]` filter with an `["any", …]` arm whose members are exactly the
 * recovered rules' filters (as a multiset — duplicate-filter rules stay
 * duplicated in both), the style hides features matching no rule, which
 * GeoLibre represents as a disabled else record. The exact-match requirement
 * keeps hand-written `any` filters that are unrelated to the rules from
 * spuriously disabling the else rule.
 */
function detectHiddenElse(
  patch: Partial<Omit<LayerStyle, "labels">>,
  renderLayers: (RawStyleLayer | undefined)[],
): void {
  if (patch.vectorStyleMode !== "rule-based" || !patch.vectorRules) return;
  // Sorted arrays (not a Set) so two rules sharing one filter — same
  // condition, different overrides — still compare equal member-for-member.
  const expected = patch.vectorRules
    .filter((rule) => !rule.isElse)
    .map((rule) => rule.filter)
    .sort();
  const filter = asArray(
    renderLayers.find((layer) => layer && Array.isArray(layer.filter))?.filter,
  );
  if (!filter || filter[0] !== "all") return;
  const anyArm = filter
    .slice(1)
    .map(asArray)
    .find((arm) => arm !== null && arm[0] === "any");
  if (!anyArm) return;
  const members = anyArm
    .slice(1)
    .map((member) => JSON.stringify(member))
    .sort();
  if (members.length !== expected.length) return;
  if (!members.every((member, index) => member === expected[index])) return;
  patch.vectorRules = patch.vectorRules.map((rule) =>
    rule.isElse ? { ...rule, enabled: false } : rule,
  );
}

/**
 * Merge a parsed import over a base {@link LayerStyle}, producing the next style.
 * The label patch is merged into the nested {@link LayerStyle.labels} object so a
 * partial label import keeps the base's other label fields.
 *
 * @param base The layer's current style.
 * @param result The output of {@link parseMapboxStyle}.
 * @returns The next {@link LayerStyle} with the imported symbology applied.
 */
export function applyMapboxStyleImport(
  base: LayerStyle,
  result: MapboxStyleImportResult,
): LayerStyle {
  return {
    ...base,
    ...result.style,
    labels: result.labels ? { ...base.labels, ...result.labels } : base.labels,
  };
}
