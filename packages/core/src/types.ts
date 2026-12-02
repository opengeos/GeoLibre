import type { GeoEditorSettings } from "./geo-editor-settings";
import type { FeatureCollection } from "geojson";
import type { GeoArrowBatch } from "./geoarrow";
export type { GeoArrowBatch };
import type { AppParameter, LayerDerivation } from "./reactive-dataflow";
export type { AppParameter, LayerDerivation };
import type { StreamingLayerConfig } from "./streaming-layer";
export type { StreamingLayerConfig };
import type { PrintLayoutConfig } from "./print-layout-config";
import projectConstants from "./project-constants.json";

export const OPENFREEMAP_BASEMAPS = [
  {
    id: "liberty",
    name: "Liberty",
    styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  },
  {
    id: "liberty-3d",
    name: "Liberty 3D",
    styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  },
  {
    id: "positron",
    name: "Positron",
    styleUrl: "https://tiles.openfreemap.org/styles/positron",
  },
  {
    id: "bright",
    name: "Bright",
    styleUrl: "https://tiles.openfreemap.org/styles/bright",
  },
  {
    id: "dark",
    name: "Dark",
    styleUrl: "https://tiles.openfreemap.org/styles/dark",
  },
  {
    id: "fiord",
    name: "Fiord",
    styleUrl: "https://tiles.openfreemap.org/styles/fiord",
  },
] as const;

/**
 * Protomaps v5 basemap flavors. These are resolved to full style URLs at use
 * time by `getProtomapsStyleUrl`, which injects the `VITE_PROTOMAPS_API_KEY`
 * runtime env var. The key is only present in builds configured with it (e.g.
 * the GitHub Pages web demo), so consumers should hide these options when no
 * key is available.
 */
export const PROTOMAPS_BASEMAPS = [
  { id: "protomaps-light", name: "Light", flavor: "light" },
  { id: "protomaps-dark", name: "Dark", flavor: "dark" },
  { id: "protomaps-white", name: "White", flavor: "white" },
  { id: "protomaps-grayscale", name: "Grayscale", flavor: "grayscale" },
  { id: "protomaps-black", name: "Black", flavor: "black" },
] as const;

export const DEFAULT_BASEMAP = "https://tiles.openfreemap.org/styles/liberty";

export const BLANK_BASEMAP = "";

export const PROJECT_VERSION: string = projectConstants.PROJECT_VERSION;

/** Built-in plugin IDs that support project-state persistence (`getProjectState` / `applyProjectState`). */
export const PLUGIN_STATE_IDS: readonly string[] = projectConstants.PLUGIN_STATE_IDS;

/**
 * Every layer type, as a runtime list so untrusted input (an imported Layer
 * Library bundle, a hand-edited project) can be validated against it.
 * {@link LayerType} is derived from this array, so the two cannot drift.
 */
export const LAYER_TYPES = [
  "geojson",
  "raster",
  "wms",
  "wmts",
  "xyz",
  "vector-tiles",
  "arcgis",
  "pmtiles",
  "mbtiles",
  "zarr",
  "lidar",
  "gaussian-splat",
  "3d-tiles",
  "cog",
  "flatgeobuf",
  "geoparquet",
  "duckdb-query",
  "deckgl-viz",
  "video",
  "image",
  "streaming",
] as const;

export type LayerType = (typeof LAYER_TYPES)[number];

export type VectorStyleMode = "single" | "graduated" | "categorized" | "rule-based" | "expression";

/**
 * One entry in a {@link LayerStyle.vectorRules} rule-based renderer. Each rule
 * pairs a MapLibre filter expression (a boolean expression array, serialized as
 * JSON) with a symbol color. Rules are evaluated top to bottom; the first whose
 * filter matches wins. The catch-all rule (`isElse`) has no filter and supplies
 * the color for features no other rule matched. Mirrors the QGIS/ArcGIS
 * rule-based renderer.
 */
export interface VectorRule {
  id: string;
  /** Human-readable label shown in the editor and the legend. */
  label: string;
  /**
   * A MapLibre boolean filter expression serialized as JSON, e.g.
   * `["==", ["get", "TYPE"], "park"]`. Ignored when {@link isElse} is set or
   * the JSON is invalid.
   */
  filter: string;
  /** The symbol fill/circle color for features this rule matches (6-digit hex). */
  color: string;
  /**
   * When true this is the catch-all "else" rule: {@link filter} is unused and
   * the rule is an unconditional fallback for features no other rule matched,
   * so the {@link minZoom}/{@link maxZoom} and {@link parentId} fields are
   * ignored on it. Its symbol overrides and {@link enabled} toggle do apply.
   */
  isElse: boolean;
  /**
   * Whether the rule participates in rendering. `false` temporarily disables
   * the rule (and, for a group, its whole subtree) without deleting it,
   * mirroring the QGIS rule checkbox. Absent means enabled.
   */
  enabled?: boolean;
  /**
   * Lowest zoom (inclusive) the rule applies at, mirroring MapLibre's layer
   * `minzoom` convention. Absent means no lower bound.
   */
  minZoom?: number;
  /**
   * Zoom the rule stops applying at (exclusive, like MapLibre's layer
   * `maxzoom`). Absent means no upper bound. Together with {@link minZoom}
   * this is the QGIS per-rule "scale range".
   */
  maxZoom?: number;
  /**
   * The id of the parent rule when this rule is nested inside a group (QGIS
   * rule tree). A child rule matches only features that also match every
   * ancestor's filter, and inherits the intersection of the ancestors' zoom
   * ranges and enabled state. A rule that has children acts as a group: its
   * own symbol is not rendered; only leaf rules draw. Absent or dangling
   * means a top-level rule.
   */
  parentId?: string;
  /**
   * Per-rule stroke/outline color override (6-digit hex): the polygon outline
   * and circle stroke color for matching features. Absent inherits the layer
   * {@link LayerStyle.strokeColor}.
   */
  strokeColor?: string;
  /**
   * Per-rule stroke width override in pixels: the line width (lines and
   * polygon outlines) and circle stroke width for matching features. Absent
   * inherits the layer {@link LayerStyle.strokeWidth}.
   */
  strokeWidth?: number;
  /**
   * Per-rule fill/circle opacity override (0..1) for matching features.
   * Absent inherits the layer {@link LayerStyle.fillOpacity}.
   */
  fillOpacity?: number;
  /**
   * Per-rule circle radius override in pixels for matching point features.
   * Absent inherits the layer {@link LayerStyle.circleRadius}.
   */
  circleRadius?: number;
}

/**
 * The fill pattern applied to polygon layers. `"none"` keeps a flat fill; the
 * named patterns are generated as recolorable sprite tiles; `"svg"` rasterizes
 * the user-supplied markup in {@link LayerStyle.fillPatternSvg}.
 */
export type FillPattern =
  | "none"
  | "hatch"
  | "cross-hatch"
  | "horizontal"
  | "vertical"
  | "dots"
  | "svg";

/**
 * The built-in marker shape for a point layer, or `"custom"` to rasterize the
 * user-supplied SVG in {@link LayerStyle.markerSvg}. Built-in shapes are drawn
 * on a sprite tile and recolored via {@link LayerStyle.markerColor}.
 */
export type MarkerShape =
  | "circle"
  | "square"
  | "triangle"
  | "diamond"
  | "star"
  | "cross"
  | "pin"
  | "custom";

/**
 * How a point layer is rendered: as individual markers, a density heatmap, or
 * clustered bubbles. Only applies to point geometry.
 */
export type PointRenderer = "single" | "heatmap" | "cluster";

/**
 * The repeated decoration symbol drawn along line features (and polygon
 * outlines), or `"none"` when decorations are off. Mirrors the QGIS
 * marker-line / arrow symbol layers: `"arrow"` renders directional arrowheads
 * that follow the line, the other shapes render as repeated markers.
 */
export type LineDecoration = "none" | "arrow" | "triangle" | "circle" | "square";

/**
 * The per-feature derived geometry rendered by the geometry generator, or
 * `"none"` when the generator is off. Mirrors QGIS geometry-generator symbol
 * layers: each feature's derived geometry (its centroid, bounding box, convex
 * hull, or a buffer) is drawn as an extra symbol over the layer's normal
 * symbology. `"centroid"` derives points; the rest derive polygons.
 */
export type GeometryGeneratorType = "none" | "centroid" | "bounding-box" | "convex-hull" | "buffer";

/**
 * Unit a stroke/line width is measured in. `"pixels"` is constant screen space;
 * `"meters"` is ground distance, so the rendered width scales with the map
 * scale (zoom). See {@link LayerStyle.strokeWidthUnit}.
 */
export type StrokeWidthUnit = "pixels" | "meters";

/**
 * The named dash patterns the Style panel offers for {@link LayerStyle.strokeDash},
 * in MapLibre `line-dasharray` units (multiples of the line width). `solid` is
 * the empty pattern. QGIS pen styles map onto the same names.
 */
export const STROKE_DASH_PRESETS = {
  solid: [],
  dashed: [4, 2],
  dotted: [1, 2],
  "dash-dot": [4, 2, 1, 2],
  "long-dash": [8, 3],
} as const satisfies Record<string, readonly number[]>;

/** A named entry of {@link STROKE_DASH_PRESETS}. */
export type StrokeDashPreset = keyof typeof STROKE_DASH_PRESETS;

/**
 * The chart drawn on top of each feature by the diagram renderer (QGIS-style
 * diagram symbology), or `"none"` when diagrams are off. Diagrams visualize
 * several numeric attributes per feature at once — e.g. election results by
 * party per county — and render through the shared deck.gl overlay on the
 * feature's point location or polygon centroid.
 */
export type DiagramType = "none" | "pie" | "donut" | "bar" | "stacked-bar";

/**
 * How the overall diagram size is determined.
 *
 * - `"fixed"`: every diagram renders at {@link LayerStyle.diagramSize} pixels.
 * - `"sum"`: scaled by the sum of the mapped attribute values, so the largest
 *   total renders at {@link LayerStyle.diagramSize} pixels (area-true square
 *   root scaling).
 * - `"attribute"`: scaled the same way by the single numeric attribute in
 *   {@link LayerStyle.diagramSizeProperty}.
 */
export type DiagramSizeMode = "fixed" | "sum" | "attribute";

/** One attribute rendered as a slice/bar of a feature diagram. */
export interface DiagramField {
  /** Numeric feature property visualized by this slice/bar. */
  property: string;
  /** Slice/bar color (6-digit hex). */
  color: string;
}

export interface VectorStyleStop {
  value: string | number;
  color: string;
  label?: string;
}

/** Attribute-driven labeling for a vector layer (rendered as a MapLibre symbol layer). */
export interface LabelStyle {
  /** Whether labels are shown for the layer. */
  enabled: boolean;
  /** Attribute field whose value becomes the label text. */
  field: string;
  /**
   * Optional MapLibre expression (JSON string) for the label text, which
   * overrides {@link field} when non-empty (e.g. concatenating several fields).
   */
  expression: string;
  /** `"point"` labels at the feature/centroid; `"line"` places them along lines. */
  placement: "point" | "line";
  /**
   * With `"line"` placement, cut a gap in the line under each label and set
   * the text in it, the way topographic maps print contour values, so the
   * label reads without a halo. Applies to line layers drawn from inline
   * GeoJSON in the MapLibre view; elsewhere labels follow the line as usual.
   */
  lineGap: boolean;
  /** Line removed on each side of the text when {@link lineGap} is on, in pixels. */
  lineGapPadding: number;
  /**
   * Distance between repeated labels along one line, in pixels (MapLibre
   * `symbol-spacing` for line placement).
   */
  lineSpacing: number;
  /**
   * With `"point"` placement, label each polygon feature once, inside its
   * largest part (as QGIS does), instead of once per part and again in every
   * map tile the polygon spans. Applies to layers drawn from inline GeoJSON in
   * the MapLibre view. Turning it off restores MapLibre's own placement.
   */
  onePerPolygon: boolean;
  /** Label text size in pixels. */
  size: number;
  /** CSS color string for the label text. */
  color: string;
  /** CSS color string for the text halo drawn behind the label. */
  haloColor: string;
  /** Width of the text halo in pixels. */
  haloWidth: number;
  /** Scale range for labels; `0` / `24` inherit the layer's own zoom range. */
  minZoom: number;
  maxZoom: number;
  /** Let labels overlap instead of hiding colliding ones. */
  allowOverlap: boolean;
  /**
   * Where the label sits relative to its anchor point (MapLibre `text-anchor`),
   * e.g. `"top"` places the text above the point. Ignored for line placement.
   */
  anchor: LabelAnchor;
  /** Horizontal label offset in ems (MapLibre `text-offset` x). */
  offsetX: number;
  /** Vertical label offset in ems (MapLibre `text-offset` y; positive is down). */
  offsetY: number;
  /** Label rotation in degrees clockwise (MapLibre `text-rotate`). */
  rotation: number;
  /** Maximum line width in ems before the label wraps (MapLibre `text-max-width`). */
  maxWidth: number;
  /** Letter-case transform applied to the label text (MapLibre `text-transform`). */
  transform: LabelTransform;
  /**
   * Render a numeric {@link field} with the locale's thousands and decimal
   * separators (issue #2336), so `1234567.5` labels as `1,234,567.5` instead
   * of running together. Non-numeric values are unaffected, and it is not
   * applied to {@link expression}, which formats its own output (MapLibre's
   * `number-format`, offered in the Expression Builder).
   */
  numberFormatEnabled: boolean;
  /** Decimal places kept while {@link numberFormatEnabled} is on (0-10). */
  numberDecimals: number;
  /**
   * BCP 47 tag picking the separators for {@link numberFormatEnabled}, from
   * {@link LABEL_NUMBER_LOCALES}. Empty (the default) follows the app's own
   * language, the way popup number fields do.
   */
  numberLocale: string;
  /**
   * How to handle features that share a label.
   *
   * - `"off"`: every feature is labeled (the historical behavior).
   * - `"unique"`: features stacked at the same point are collapsed to a single
   *   label, so co-located points (e.g. several antennas at one cell site) do not
   *   stack overlapping text.
   * - `"concatenate"`: co-located points are merged into one label that joins
   *   their distinct {@link field} values, one per line.
   *
   * Applies to point layers rendered through the inline GeoJSON path and uses
   * {@link field} (not {@link expression}) as the label value.
   */
  dedupe: LabelDedupe;
  /**
   * Data-defined override for {@link size}: a MapLibre expression (JSON
   * string) producing a number, e.g. sizing labels by population. Empty means
   * "use the literal {@link size}". Like the other data-defined overrides
   * below, it reads source feature attributes, so it is skipped while
   * {@link dedupe} collapsing is active (the aggregated features carry only
   * the label value).
   */
  sizeExpression: string;
  /**
   * Data-defined override for {@link color}: a MapLibre expression (JSON
   * string) producing a color, e.g. coloring labels by category.
   */
  colorExpression: string;
  /**
   * Data-defined label opacity: a MapLibre expression (JSON string) producing
   * a number in 0..1. When set it replaces the layer-wide opacity for labels
   * (wrapping it would invalidate top-level `["zoom"]` interpolations).
   */
  opacityExpression: string;
  /**
   * Per-feature label visibility: a MapLibre expression (JSON string)
   * producing a boolean. Features evaluating false get no label (e.g. hide
   * labels below an attribute threshold). Combined with the layer's other
   * feature filters.
   */
  visibilityExpression: string;
  /**
   * Per-feature placement priority: a MapLibre expression (JSON string)
   * producing a number, applied as `symbol-sort-key`. Labels with lower
   * values are placed first, so they win when space is tight.
   */
  priorityExpression: string;
}

/** MapLibre `text-anchor` positions offered for {@link LabelStyle.anchor}. */
export type LabelAnchor =
  | "center"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

/** Letter-case transform offered for {@link LabelStyle.transform}. */
export type LabelTransform = "none" | "uppercase" | "lowercase";

/** Duplicate-label handling offered for {@link LabelStyle.dedupe}. */
export type LabelDedupe = "off" | "unique" | "concatenate";

/**
 * Cartographic blend modes offered for {@link LayerStyle.blendMode}.
 *
 * The list is bounded by what WebGL *fixed-function* blending can express --
 * one `blendFunc` factor pair plus one `blendEquation` -- because that is the
 * only blend state MapLibre's renderer exposes, and it applies to colour and
 * alpha together. Two consequences shaped this list:
 *
 * - Modes needing the destination colour inside a fragment shader (`overlay`,
 *   `color-dodge`, `soft-light`, `difference`, and the non-separable HSL modes)
 *   are absent. MapLibre draws straight into the map framebuffer, which a
 *   shader cannot sample, so computing them would need an extra copy pass.
 * - `darken` and `subtract` are absent even though `MIN` and
 *   `FUNC_REVERSE_SUBTRACT` look like they would serve. Both also apply to the
 *   alpha channel, where they drive the map canvas transparent: `MIN` takes the
 *   whole canvas to `min(0, dst) = 0` everywhere the layer does not cover, and
 *   `FUNC_REVERSE_SUBTRACT` leaves `dstA - srcA` inside it. Correcting either
 *   needs `blendEquationSeparate` / `blendFuncSeparate`, which MapLibre's state
 *   tracker does not offer.
 *
 * Every mode here leaves the canvas opaque and leaves the map untouched
 * wherever the layer contributes nothing. See `docs/user-guide/layers.md`.
 */
export const BLEND_MODES = ["normal", "multiply", "screen", "lighten", "add"] as const;

/**
 * How a layer's pixels combine with the map beneath it. `"normal"` is ordinary
 * alpha compositing (the default, and what every layer did before blend modes
 * existed). See {@link BLEND_MODES}.
 */
export type BlendMode = (typeof BLEND_MODES)[number];

/**
 * The mode a layer renders with unless it says otherwise. Declared separately
 * from {@link DEFAULT_LAYER_STYLE} so consumers get a non-optional
 * {@link BlendMode} to fall back to: `blendMode` is optional on
 * {@link LayerStyle}, so `DEFAULT_LAYER_STYLE.blendMode` is typed
 * `BlendMode | undefined` however it is initialized.
 */
export const DEFAULT_BLEND_MODE: BlendMode = "normal";

export interface LayerStyle {
  minZoom: number;
  maxZoom: number;
  fillColor: string;
  strokeColor: string;
  strokeWidth: number;
  /**
   * Unit the {@link strokeWidth} value is expressed in.
   *
   * - `"pixels"` (default): a constant screen-space width that never changes
   *   with zoom — the historical behavior.
   * - `"meters"`: a ground-distance width, so the rendered line stays
   *   proportional to the map scale (thicker zoomed in, thinner zoomed out),
   *   matching QGIS "map units". Only affects line/polygon-outline rendering;
   *   point/circle outlines remain pixel-based.
   */
  strokeWidthUnit: StrokeWidthUnit;
  /**
   * Opacity (0..1) of lines, polygon outlines and point outlines, applied on
   * top of the layer opacity, so a translucent outline can sit over an opaque
   * fill. A per-feature simplestyle `stroke-opacity` replaces it for features
   * that carry one, as `fill-opacity` replaces {@link fillOpacity}.
   */
  strokeOpacity: number;
  /**
   * Dash pattern of lines and polygon outlines: alternating dash and gap
   * lengths in multiples of the stroke width, as MapLibre's `line-dasharray`
   * takes them. Empty draws a solid line. See {@link STROKE_DASH_PRESETS}.
   */
  strokeDash: number[];
  /** Blur in pixels applied to lines and polygon outlines; 0 keeps them sharp. */
  strokeBlur: number;
  fillOpacity: number;
  circleRadius: number;
  textColor: string;
  textHaloColor: string;
  textHaloWidth: number;
  textSize: number;
  labels: LabelStyle;
  extrusionEnabled: boolean;
  extrusionColor: string;
  extrusionOpacity: number;
  extrusionHeightProperty: string;
  extrusionHeightScale: number;
  extrusionBase: number;
  /**
   * Attribute whose value, times {@link extrusionBaseScale}, is added to
   * {@link extrusionBase} per feature, so one layer can stack floors from a
   * `level` field. Empty keeps the flat base. Like the height, the base is an
   * altitude in metres, not a thickness: the roof still comes from the height.
   */
  extrusionBaseProperty: string;
  /** Multiplier for {@link extrusionBaseProperty} (e.g. metres per floor). */
  extrusionBaseScale: number;
  /**
   * When above 0, every feature is this many metres tall on top of its base
   * (roof = base + floor height), and the height property and expression are
   * ignored. 0 keeps the height as the roof's altitude.
   */
  extrusionFloorHeight: number;
  extrusionAdvancedStyleEnabled: boolean;
  extrusionColorExpression: string;
  extrusionHeightExpression: string;
  /**
   * Advanced-mode MapLibre expression for the extrusion base, as JSON. When it
   * parses it wins over {@link extrusionBase} and {@link extrusionBaseProperty}.
   */
  extrusionBaseExpression: string;
  /**
   * When true, a vector layer whose coordinates carry Z values (e.g. a GPX
   * track with elevations) renders in true 3D through the shared deck.gl
   * overlay instead of MapLibre's flat 2D layers, so features sit at their
   * own altitude. Orthogonal to {@link extrusionEnabled}, which extrudes flat
   * polygons by an attribute; only one of the two should be on at a time.
   */
  elevation3dEnabled: boolean;
  /** Multiplier applied to each coordinate's Z value (vertical exaggeration). */
  elevation3dVerticalScale: number;
  /** Constant altitude offset in meters added after the vertical scale. */
  elevation3dOffset: number;
  vectorStyleMode: VectorStyleMode;
  vectorStyleProperty: string;
  vectorStyleClassCount: number;
  vectorStyleColorRamp: string;
  vectorStyleClassificationScheme: string;
  vectorStyleStops: VectorStyleStop[];
  vectorStyleExpression: string;
  /**
   * Ordered rules for the `"rule-based"` {@link vectorStyleMode}. Compiled to a
   * MapLibre `case` color expression (first matching filter wins, catch-all
   * last). See {@link VectorRule}.
   */
  vectorRules: VectorRule[];
  /**
   * When true, the point circle radius (or line width) is sized by a numeric
   * field via an `interpolate` between {@link proportionalSizeMinValue} ..
   * {@link proportionalSizeMaxValue} mapped onto {@link proportionalSizeMinRadius}
   * .. {@link proportionalSizeMaxRadius} (QGIS "graduated → size" / proportional
   * symbols). Orthogonal to the color {@link vectorStyleMode}.
   */
  proportionalSizeEnabled: boolean;
  proportionalSizeProperty: string;
  proportionalSizeMinValue: number;
  proportionalSizeMaxValue: number;
  proportionalSizeMinRadius: number;
  proportionalSizeMaxRadius: number;
  /**
   * Polygon fill pattern. `"none"` keeps the flat fill; other values render a
   * recolorable sprite tile ({@link fillPatternColor}); `"svg"` rasterizes
   * {@link fillPatternSvg}. See {@link FillPattern}.
   */
  fillPattern: FillPattern;
  fillPatternColor: string;
  /** Raw SVG markup (or a data URL) used when {@link fillPattern} is `"svg"`. */
  fillPatternSvg: string;
  /**
   * When true, point features render as a marker icon ({@link markerShape})
   * instead of a plain circle. Built-in shapes are recolored via
   * {@link markerColor}; `"custom"` rasterizes {@link markerSvg}.
   */
  markerEnabled: boolean;
  markerShape: MarkerShape;
  markerColor: string;
  markerSize: number;
  /**
   * The custom marker image used when {@link markerShape} is `"custom"`: raw
   * SVG markup, a `data:` URL (SVG or a raster PNG/JPEG/GIF), or an `http(s)`
   * URL. Only SVG sources take {@link markerColor}; raster images draw as-is.
   */
  markerSvg: string;
  /**
   * When true, per-feature [simplestyle-spec](https://github.com/mapbox/simplestyle-spec)
   * properties (`fill`, `fill-opacity`, `stroke`, `stroke-width`,
   * `stroke-opacity`, `marker-color`) override the flat layer style on a
   * per-feature basis. Set automatically when a GeoJSON layer is added whose
   * features carry these properties (e.g. styled KML/KMZ), so embedded
   * symbology renders without manual configuration.
   */
  simpleStyleEnabled: boolean;
  /**
   * Per-feature chart symbology (QGIS-style diagrams). `"none"` disables it;
   * any other value renders one {@link DiagramType} chart per feature over the
   * layer's normal symbology, built from the numeric attributes in
   * {@link diagramFields}. See `@geolibre/core`'s `diagram.ts` helpers.
   */
  diagramType: DiagramType;
  /** Attributes (and their colors) charted by the diagram renderer, in order. */
  diagramFields: DiagramField[];
  /** How the per-feature diagram size is determined. */
  diagramSizeMode: DiagramSizeMode;
  /**
   * Diagram size in pixels: the rendered diameter/height for `"fixed"` sizing,
   * or the diameter/height of the largest feature for scaled sizing.
   */
  diagramSize: number;
  /** Numeric attribute driving `"attribute"` sizing (see {@link DiagramSizeMode}). */
  diagramSizeProperty: string;
  /** Minimum zoom at which diagrams are drawn, to avoid clutter when zoomed out. */
  diagramMinZoom: number;
  /**
   * When true, diagrams that would overlap an already-placed diagram on screen
   * are skipped (largest first), decluttering dense areas. Recomputed as the
   * view changes.
   */
  diagramDeclutter: boolean;
  pointRenderer: PointRenderer;
  heatmapRadius: number;
  heatmapIntensity: number;
  /** Built-in color ramp used by the heatmap density renderer. */
  heatmapColorRamp: string;
  /** Numeric feature property used as heatmap weight; blank gives every point equal weight. */
  heatmapWeightProperty: string;
  clusterRadius: number;
  clusterMaxZoom: number;
  /**
   * When true, the polygon fill renders *inverted*: the area outside the
   * features is filled (with {@link fillColor}/{@link fillOpacity}) and the
   * features themselves become holes, mirroring the QGIS "Inverted polygons"
   * renderer. Feature outlines still render normally. Only applies to layers
   * with polygon geometry; ignored while {@link extrusionEnabled} is on.
   */
  invertedFillEnabled: boolean;
  /**
   * Repeated decoration symbol drawn along line features and polygon outlines
   * (QGIS marker-line / arrow lines). `"none"` disables it. See
   * {@link LineDecoration}.
   */
  lineDecoration: LineDecoration;
  /**
   * Decoration symbol color (6-digit hex). An empty string inherits
   * {@link strokeColor} so decorations follow the stroke by default.
   */
  lineDecorationColor: string;
  /** Decoration symbol size in pixels. */
  lineDecorationSize: number;
  /** Distance between consecutive decoration symbols in pixels. */
  lineDecorationSpacing: number;
  /**
   * Per-feature derived geometry drawn over the layer's normal symbology
   * (QGIS geometry generator). `"none"` disables it. See
   * {@link GeometryGeneratorType}.
   */
  geometryGenerator: GeometryGeneratorType;
  /** Buffer distance in meters for the `"buffer"` generator. */
  geometryGeneratorBufferDistance: number;
  /**
   * Attribute driving the `"buffer"` generator's distance, so each feature is
   * buffered by its own value in meters (QGIS data-defined override on a
   * geometry-generator symbol). An empty string buffers every feature by the
   * flat {@link geometryGeneratorBufferDistance}, which also stands in for
   * features whose value is missing or non-numeric.
   */
  geometryGeneratorBufferProperty: string;
  /** Fill color (6-digit hex) for generated polygons and centroid points. */
  geometryGeneratorFillColor: string;
  /** Outline color (6-digit hex) for generated geometry. */
  geometryGeneratorStrokeColor: string;
  /** Outline width in pixels for generated geometry. */
  geometryGeneratorStrokeWidth: number;
  /** Fill opacity (0..1) for generated polygons and centroid points. */
  geometryGeneratorOpacity: number;
  /** Circle radius in pixels for generated centroid points. */
  geometryGeneratorCircleRadius: number;
  /**
   * Attribute driving the radius of generated centroid points, scaling them
   * between {@link geometryGeneratorSizeMinRadius} and
   * {@link geometryGeneratorSizeMaxRadius} across
   * {@link geometryGeneratorSizeMinValue} ..
   * {@link geometryGeneratorSizeMaxValue} (proportional symbols on the derived
   * centroids). An empty string draws every centroid at the flat
   * {@link geometryGeneratorCircleRadius}.
   *
   * Deliberately separate from {@link proportionalSizeProperty}: that one also
   * drives line width, so reusing it here would resize a polygon layer's
   * outlines as a side effect of sizing its centroids.
   */
  geometryGeneratorSizeProperty: string;
  geometryGeneratorSizeMinValue: number;
  geometryGeneratorSizeMaxValue: number;
  geometryGeneratorSizeMinRadius: number;
  geometryGeneratorSizeMaxRadius: number;
  rasterBrightnessMin: number;
  rasterBrightnessMax: number;
  rasterSaturation: number;
  rasterContrast: number;
  rasterHueRotate: number;
  /**
   * How this layer composites onto whatever is drawn beneath it. `"normal"`
   * (the default) is ordinary alpha compositing; `"multiply"` is the classic
   * cartographic case of laying colour over a hillshade so the relief still
   * reads through. Applies to the layer's own rendered geometry and raster
   * tiles, not to its labels, which stay legible on top. See
   * {@link BLEND_MODES} for the available modes and why the list is what it is.
   */
  blendMode?: BlendMode;
}

/**
 * `metadata` flag of a control-rendered `vector-tiles` record (an external
 * native layer, painted on the 2D map by its plugin control) whose own
 * `style` and `source.sourceLayer` describe that paint well enough for the
 * globe to draw it as a plain vector tile layer. The Overture Maps plugin sets
 * it: its control adds the PMTiles layers to MapLibre directly, which the
 * globe's control facade only records, so without this the drape's 2D sync
 * would see an ordering-only row and draw nothing.
 */
export const DRAPE_AS_VECTOR_TILES = "drapeAsVectorTiles";

export const DEFAULT_LAYER_STYLE: LayerStyle = projectConstants.DEFAULT_LAYER_STYLE as LayerStyle;

/**
 * Read a layer style property, falling back to the shared default when the
 * layer does not define it. Shared by `@geolibre/map` and the desktop app so
 * the two consumers cannot drift.
 */
export function styleValue<K extends keyof LayerStyle>(style: LayerStyle, key: K): LayerStyle[K] {
  return style[key] ?? DEFAULT_LAYER_STYLE[key];
}

/**
 * Feature-count threshold above which a local vector (GeoJSON) layer is rendered
 * through client-side vector tiles (geojson-vt / supercluster served by a custom
 * MapLibre protocol) instead of one in-memory geojson source pushed via
 * `setData`. Small layers stay on the simpler inline path. Mirrors the
 * `MAX_CEREUS_FEATURES` precedent in the desktop SQL engine.
 */
export const LARGE_VECTOR_FEATURE_THRESHOLD = 50_000;

/**
 * Decide whether a vector layer should use the tiled rendering path.
 *
 * @param data - The layer's feature collection or GeoArrow batch (may be undefined for
 *   non-vector layers).
 * @returns `true` when the feature count exceeds
 *   {@link LARGE_VECTOR_FEATURE_THRESHOLD}.
 */
export function shouldUseTiledRendering(
  data: GeoJSON.FeatureCollection | GeoArrowBatch | undefined,
): boolean {
  if (!data) return false;
  if ("featureCount" in data && typeof data.featureCount === "number") {
    return data.featureCount > LARGE_VECTOR_FEATURE_THRESHOLD;
  }
  if ("features" in data && Array.isArray(data.features)) {
    return data.features.length > LARGE_VECTOR_FEATURE_THRESHOLD;
  }
  return false;
}

/**
 * Match statistics from the last time a {@link LayerJoin} was applied, shown in
 * the Joins UI so silent key mismatches are visible (mirrors QGIS's join
 * feedback). Recomputed on every apply; persisted harmlessly with the join.
 */
export interface LayerJoinStats {
  /** Target features whose key matched a join-table row. */
  matchedCount: number;
  /** Target features with no matching join-table row (their joined columns are null). */
  unmatchedTargetCount: number;
  /** Join-table rows (with a non-empty key) that matched no target feature. */
  unmatchedJoinCount: number;
}

/**
 * A persistent attribute join attached to a layer (QGIS Layer Properties →
 * Joins): a live left join that augments the layer's attribute table with
 * columns from another layer (typically a geometry-less table added via
 * Delimited Text with no coordinate fields) matched on a key field. Unlike the
 * Processing → Vector attribute join, the layer keeps its identity — styles,
 * labels, and position — and the joined columns refresh whenever the join
 * table's data changes. Definitions persist in `.geolibre.json` and re-resolve
 * on project load. See `joins.ts` for the engine.
 */
export interface LayerJoin {
  /** Stable id for list edits. */
  id: string;
  /** Id of the layer providing the joined columns (its geometry is ignored). */
  joinLayerId: string;
  /** Key field on the layer that owns this join. */
  targetField: string;
  /** Key field on the join layer. */
  joinField: string;
  /**
   * Join-layer fields to bring over; `undefined` brings every field except the
   * key. Names are the join layer's own (pre-prefix) field names.
   */
  fields?: string[];
  /** Optional prefix prepended to every joined column name (as in QGIS). */
  prefix?: string;
  /** `false` detaches the joined columns without deleting the definition. */
  enabled?: boolean;
  /**
   * Bookkeeping written by the engine: the output column names this join added
   * to the layer's features. Applying joins strips these first, which makes
   * re-application idempotent without keeping a duplicate copy of the base
   * data (base columns always win a name collision, so a joined column never
   * shadows one). Not user-editable.
   */
  addedFields?: string[];
  /** Last-run match statistics; see {@link LayerJoinStats}. */
  stats?: LayerJoinStats;
}

/** Edit-widget kinds the Attribute Form designer can assign to a field. */
export type AttributeFormWidget =
  | "text"
  | "number"
  | "range"
  | "checkbox"
  | "date"
  | "valueMap"
  | "attachment";

/**
 * Where a dropdown reads its entries from when they are another layer's rows
 * (a QGIS Value Relation or Relation Reference). Resolved against that
 * layer's current features each time a form is shown, so a record added to
 * the referenced layer is selectable at once.
 */
export interface AttributeFormValueRelation {
  /** Id of the referenced layer in the same project. */
  layerId: string;
  /** Property of the referenced features that is stored on this field. */
  keyField: string;
  /** Property shown as the entry's label. */
  labelField?: string;
  /**
   * QGIS expression evaluated per referenced feature for the label, used when
   * there is no {@link labelField} (a Relation Reference shows the referenced
   * layer's display expression).
   */
  labelExpression?: string;
}

/** A run of fields in a form: a tab or group box in QGIS, or the fields between two. */
export interface AttributeFormSection {
  /** Heading shown above the run; empty for none. */
  title: string;
  /** Field names, in the order they are shown. */
  fields: string[];
}

/** One selectable entry of a `valueMap` widget (stored value + display label). */
export interface AttributeFormValueMapEntry {
  /** The value written to the feature property (compared as a string). */
  value: string;
  /** Human-readable label shown in the dropdown; defaults to {@link value}. */
  label?: string;
}

/**
 * Per-field configuration authored in the Attribute Form designer (layer
 * properties → Attributes Form, QGIS-style): which edit widget the attribute
 * editing surfaces render for the field, plus optional expression-based
 * constraints and conditional visibility. Consumed by the attribute table's
 * inline editor and the Field Collection capture form; helpers live in
 * `attribute-form.ts`.
 */
export interface AttributeFormFieldConfig {
  /** Feature property key this configuration applies to. */
  field: string;
  widget: AttributeFormWidget;
  /** Display label override shown in forms instead of the raw field name. */
  alias?: string;
  /**
   * When true, a null/empty value fails validation. Checkbox widgets are
   * exempt: unchecked is a valid state, not a missing value.
   */
  required?: boolean;
  /**
   * Dropdown entries for the `valueMap` widget. With a {@link valueRelation}
   * these are only the fallback used while the referenced layer is missing or
   * has not loaded.
   */
  valueMap?: AttributeFormValueMapEntry[];
  /** Read the dropdown's entries from another layer's features. */
  valueRelation?: AttributeFormValueRelation;
  /**
   * Declared storage type of the field. When set, coercion follows it instead
   * of guessing from the value map (a text field whose codes are "1" and "2"
   * still stores strings), and validation rejects values of another type or,
   * for `integer`, fractional numbers. Service-derived configs (ArcGIS domains)
   * set it from the field's declared type; designer-authored configs leave it
   * unset.
   */
  valueType?: "string" | "number" | "integer";
  /** Lower bound for `number`/`range` widgets (inclusive). */
  min?: number;
  /** Upper bound for `number`/`range` widgets (inclusive). */
  max?: number;
  /** Step for the `range` widget's input. */
  step?: number;
  /**
   * Boolean MapLibre expression that must evaluate to `true` against the
   * feature's (candidate) properties for the value to be accepted, e.g.
   * `[">", ["get", "population"], 0]`. Stored as the expression source string
   * the Expression Builder edits.
   */
  constraintExpression?: string;
  /** Human-readable message shown when the constraint fails. */
  constraintDescription?: string;
  /**
   * Boolean MapLibre expression controlling whether the field is shown in
   * attribute forms; `false` hides the field (and skips its validation).
   * Empty/invalid expressions fail open so a typo cannot hide data entry.
   */
  visibilityExpression?: string;
  /**
   * Expression that pre-fills the field when a new feature is captured, in
   * the QGIS expression subset `qgis-expression.ts` evaluates: `now()`,
   * `uuid()`, `"site" || '-' || format_date(now(), 'yyyyMMdd')`, or a GPS
   * variable such as `@position_horizontal_accuracy`. An expression that
   * cannot be evaluated leaves the field empty.
   */
  defaultValue?: string;
}

/** The Attribute Form designer's whole per-layer configuration. */
export interface AttributeFormConfig {
  fields: AttributeFormFieldConfig[];
  /**
   * Runs of fields the capture form shows in order, each under its title. A
   * run with an empty title has no heading (fields that sit between two
   * groups). A field no section lists is shown after them. Absent means one
   * flat list.
   */
  sections?: AttributeFormSection[];
}

/** Point of contact recorded in a layer's {@link LayerDescriptiveMetadata}. */
export interface LayerMetadataContact {
  name?: string;
  email?: string;
  organization?: string;
}

/** A related resource recorded in a layer's {@link LayerDescriptiveMetadata}. */
export interface LayerMetadataLink {
  /** Absolute URL of the resource. */
  href: string;
  /** Relation type (STAC/IANA link relation such as `"license"` or `"related"`). */
  rel?: string;
  /** Human-readable label. */
  title?: string;
}

/**
 * Time span the layer's data covers. Each bound is an ISO 8601 date
 * (`YYYY-MM-DD`) or date-time; either may be omitted for an open interval.
 */
export interface LayerMetadataTemporalExtent {
  start?: string;
  end?: string;
}

/**
 * User-authored, catalog-style description of a layer (issue #2858), edited in
 * the layer's Metadata dialog and exported as a STAC Item. Distinct from the
 * internal {@link GeoLibreLayer.metadata} record the renderers and plugins key
 * off: every field here is free-form documentation that changes nothing about
 * how the layer renders. Helpers live in `layer-descriptive-metadata.ts`.
 */
export interface LayerDescriptiveMetadata {
  title?: string;
  /** Free-text summary of the data (STAC `description`, ISO abstract). */
  abstract?: string;
  keywords?: string[];
  /** SPDX license identifier (e.g. `"CC-BY-4.0"`) or free text. */
  license?: string;
  /** Credit line for the data's producers. */
  attribution?: string;
  contact?: LayerMetadataContact;
  /** How the data was produced: sources and processing steps. */
  lineage?: string;
  temporalExtent?: LayerMetadataTemporalExtent;
  links?: LayerMetadataLink[];
}

/**
 * How a popup renders one field's value (issue #2113). `"auto"` reproduces the
 * untyped rendering the Identify popup has always done — sanitized KML
 * `description` markup, an inline `data:image/*;base64` value as a thumbnail,
 * anything else stringified. The remaining kinds are explicit author choices
 * so a popup never has to guess from the value.
 */
export type PopupFieldKind = "auto" | "text" | "number" | "date" | "link" | "image";

/** How a `"date"` field's value is written out. */
export type PopupDateFormat = "date" | "datetime" | "time" | "iso" | "year";

/** Value formatting for one popup field. Every part is optional. */
export interface PopupFieldFormat {
  /** Fixed number of decimals for a `"number"` field. */
  decimals?: number;
  /** Group thousands with the locale's separator (`"number"` fields). */
  thousands?: boolean;
  /** Date rendering for a `"date"` field; defaults to `"date"`. */
  dateFormat?: PopupDateFormat;
  /** Text placed before the formatted value. */
  prefix?: string;
  /** Text placed after the formatted value, e.g. a unit suffix. */
  suffix?: string;
  /** Link text for a `"link"` field; the value itself is used when unset. */
  linkLabel?: string;
}

/** One field's entry in a layer's popup configuration. */
export interface PopupFieldConfig {
  /** Feature property key. */
  field: string;
  /** Display label shown instead of the raw field name. */
  label?: string;
  /** How the value renders; defaults to `"auto"`. */
  kind?: PopupFieldKind;
  format?: PopupFieldFormat;
  /** Include this field in the hover tooltip's short subset. */
  hover?: boolean;
}

/**
 * Per-layer configuration for what a viewer sees when they interact with a
 * feature (issue #2113): which fields the Identify popup shows, in what order,
 * under what labels and formatting, plus an optional hover tooltip.
 *
 * A layer with no `popup` block behaves exactly as it did before this existed:
 * the layer name as the heading, then every property as a key/value row.
 * {@link GeoLibreLayer.fieldVisibility} stays authoritative — a `"hidden"` or
 * `"excluded"` field is dropped even when a popup config names it.
 */
export interface LayerPopupConfig {
  /** `false` suppresses the Identify popup for this layer. Defaults to `true`. */
  click?: boolean;
  /** `true` shows a hover tooltip built from the `hover` fields. Defaults to `false`. */
  hover?: boolean;
  /** Field whose value titles the popup instead of the layer name. */
  titleField?: string;
  /**
   * MapLibre expression source producing the popup title. Wins over
   * {@link titleField}; when it fails or produces nothing the title falls
   * through to `titleField`, and only then to the layer name.
   */
  titleExpression?: string;
  /**
   * MapLibre expression source producing the whole popup body as text, for
   * authors who want a sentence rather than a table. When it evaluates, it
   * replaces the field rows.
   */
  bodyExpression?: string;
  /** `false` drops the synthetic `id` row. Defaults to `true`. */
  showFeatureId?: boolean;
  /**
   * Widest the click popup may grow, in CSS pixels. Unset keeps the default
   * (520px, or 420px for a popup carrying an image). Clamped to the range
   * `resolvePopupMaxWidth` enforces and always capped by the viewport, so a
   * value wider than the window still leaves the map usable.
   */
  maxWidth?: number;
  /**
   * Tallest an `"image"` field's thumbnail may draw inside the popup, in CSS
   * pixels. Unset keeps the default (`min(50vh, 420px)`). Clamped by
   * `resolvePopupImageHeight`. Pair it with {@link maxWidth} for a
   * bigger picture: the thumbnail keeps its aspect ratio, so widening the
   * popup is what lets a landscape photo use the extra height.
   */
  imageHeight?: number;
  /**
   * The fields to show and their order. An empty or absent list keeps today's
   * behavior: every visible property, in the feature's own key order.
   */
  fields?: PopupFieldConfig[];
}

/**
 * A virtual field attached to a vector layer (QGIS Field Calculator → "Create
 * virtual field", issue #1321): a column defined by a MapLibre expression that
 * recomputes live instead of being written once as static values. The engine
 * (`virtual-fields.ts`) materializes the computed values into the layer's
 * feature properties — so the attribute table, Expression Builder,
 * data-driven styling, labels, and selection all see the column with no
 * further wiring — and re-derives them whenever the layer's data (or its
 * joins) change. Definitions persist in `.geolibre.json` and re-resolve on
 * project load; the expression is a declarative MapLibre expression (never
 * arbitrary code), so re-evaluating it from a shared project file is safe.
 */
export interface LayerVirtualField {
  /** Stable id for list edits. */
  id: string;
  /** The output column name. A name already taken by a base column is skipped. */
  name: string;
  /**
   * MapLibre expression source (JSON text, e.g. `["/", ["get", "pop"],
   * ["get", "area_km2"]]`) evaluated against each feature.
   */
  expression: string;
  /** `false` detaches the computed column without deleting the definition. */
  enabled?: boolean;
  /**
   * Bookkeeping written by the engine: the column name actually materialized
   * on the last apply, absent when the field was disabled, failed to compile,
   * or was skipped because the name collided with an existing column.
   * Applying virtual fields strips these first, which makes re-application
   * idempotent (an existing column is never shadowed, so stripping exactly
   * restores the pre-apply properties). Not user-editable.
   */
  addedField?: string;
  /** Compile error from the last apply, when the expression failed to parse. */
  error?: string;
  /**
   * Features whose evaluation threw at runtime on the last apply (their cell
   * is null). Surfaced so the UI can warn without one bad feature aborting
   * the whole column.
   */
  errorCount?: number;
}

/**
 * Quick filters (issue #2114): the data-driven filter controls a layer offers
 * in its Quick Filters section. What persists is the *control state* — field,
 * kind, chosen values — not the compiled output; `quick-filters.ts` compiles it
 * to a MapLibre filter at sync time so a saved filter can always be reopened
 * and edited.
 */

/** Which control a quick filter renders, and how it compiles. */
export type QuickFilterKind = "categorical" | "range" | "date" | "text";

/** The comparison a `text` quick filter applies (always case-insensitive). */
export type QuickFilterTextOperator = "contains" | "startsWith" | "equals";

/**
 * How a date field stores its values, deciding whether a `date` quick filter
 * compares ISO text or epoch numbers. `iso` covers both `YYYY-MM-DD` and full
 * `YYYY-MM-DDTHH:MM:SSZ` timestamps: only the leading `YYYY-MM-DD` slice is
 * compared, so a trailing time, a milliseconds fraction, or a `Z` cannot break
 * a boundary. Mirrors (deliberately, in a smaller form) the value kinds the
 * Time Slider's `detectValueKind` reports.
 */
export type QuickFilterDateKind = "iso" | "epochMs" | "epochS";

/** A single filter control persisted on a layer. */
export interface LayerQuickFilter {
  /** Stable id, used as the React key and for edits/removal. */
  id: string;
  /** The feature property this control narrows. */
  field: string;
  kind: QuickFilterKind;
  /**
   * `false` keeps the control configured but inert, so a filter can be muted
   * without losing the values chosen for it. Defaults to enabled.
   */
  enabled?: boolean;
  /**
   * `categorical`: the chosen values. An empty (or omitted) selection means
   * "every value" and compiles to nothing — unchecking the last box clears the
   * filter rather than emptying the map.
   */
  values?: (string | number | boolean)[];
  /**
   * `categorical`: also keep features whose value is blank (a missing
   * property, `null`, or an empty string), the ones the Dashboard charts group
   * as "(blank)". Kept apart from `values` so it can never collide with a real
   * value that happens to read "(blank)". On its own it keeps only the blanks.
   */
  includeBlank?: boolean;
  /** `range`: inclusive bounds. `null`/omitted leaves that side open. */
  min?: number | null;
  max?: number | null;
  /**
   * `date`: inclusive `YYYY-MM-DD` bounds. The end day is included in full, so
   * a timestamp field filtered to a single day keeps that whole day.
   */
  start?: string | null;
  end?: string | null;
  /** `date`: how the field stores its values. Defaults to `iso`. */
  dateKind?: QuickFilterDateKind;
  /** `text`: the comparison. Defaults to `contains`. */
  operator?: QuickFilterTextOperator;
  /** `text`: the needle. Blank means no constraint. */
  text?: string;
}

/**
 * Floor picker (issue #3341): which floors of a multi-level layer are drawn.
 *
 * `all` (the default) draws every floor; `only` draws the chosen one; `below`
 * draws it and every floor under it, the cutaway view of a building with the
 * upper storeys lifted off.
 */
export type LevelFilterMode = "all" | "only" | "below";

/**
 * A layer linked to the on-map floor picker. The picker lists the levels found
 * in {@link field} across every linked layer and writes the choice back here.
 *
 * {@link values} holds the raw attribute values that match the choice, so the
 * compiled filter is a plain `in` test every renderer evaluates the same way,
 * even for OpenStreetMap's multi-level values such as `"0;1"` or `"0-2"`.
 */
export interface LayerLevelFilter {
  /** The feature property that holds the floor, e.g. `level` or `ordinal`. */
  field: string;
  /** Which floors are drawn. Defaults to `all`. */
  mode?: LevelFilterMode;
  /** The chosen level, as the picker labels it (`"-1"`, `"0"`, `"G"`). */
  level?: string | null;
  /**
   * The raw `field` values that match {@link level} under {@link mode},
   * resolved from the layer's features when the choice is made. Ignored in
   * `all` mode. Absent while unresolved, which draws every floor until the
   * picker resolves it.
   */
  values?: (string | number)[];
}

/** Persisted refresh policy and most recent synchronization result for a layer. */
export interface LayerConnection {
  /** Owning layer id. Repeated here so records remain self-describing when exported. */
  layerId: string;
  /** Automatic refresh cadence in seconds, or null for manual synchronization only. */
  interval: number | null;
  /** ISO timestamp of the most recent successful synchronization. */
  lastSyncedAt: string | null;
  /** Most recent synchronization error. Cleared by a successful synchronization. */
  lastError: string | null;
  /** Whether a failed synchronization retains the last good data or clears it. */
  onFailure: "keep-last" | "clear";
}

/**
 * Configuration for automatic feature editor tracking (Issue #1677).
 * Maintains `created_by`, `created_at`, `edited_by`, `edited_at` fields
 * automatically when features are created or updated.
 */
export interface EditorTrackingConfig {
  /** `true` enables automatic creation/edit timestamp and author stamping. */
  enabled: boolean;
  /** Field name for creation author (default `"created_by"`). */
  createdByField?: string;
  /** Field name for creation timestamp (default `"created_at"`). */
  createdAtField?: string;
  /** Field name for last-edit author (default `"edited_by"`). */
  editedByField?: string;
  /** Field name for last-edit timestamp (default `"edited_at"`). */
  editedAtField?: string;
}

/**
 * Visibility of a layer's attribute field.
 * - "hidden": Not shown in the attribute table, identify popup, tooltips, or field pickers, but remains in the data.
 * - "excluded": Removed entirely from the data when the project is shared or exported.
 */
export type FieldVisibility = "hidden" | "excluded";

/**
 * Resolved boolean capability flags for a layer.
 */
export interface LayerCapabilityFlags {
  /** Can the layer's features or attributes be queried / identified. */
  query: boolean;
  /** Can new features be created/added to the layer. */
  create: boolean;
  /** Can existing features/attributes be modified. */
  update: boolean;
  /** Can features be deleted from the layer. */
  delete: boolean;
  /** Can the layer data/symbology be exported/downloaded. */
  export: boolean;
}

/**
 * Explicit capability flags defining what actions a user/session may perform on a layer,
 * plus an optional server-stored saved view reference for server-backed layers (issue #1675).
 * Any omitted capability falls back to the inferred default behavior for that layer's source.
 */
export interface LayerCapabilities extends Partial<LayerCapabilityFlags> {
  /**
   * Optional name of a server-stored saved view definition.
   * Only applies to server-backed per-request layers (such as PostGIS tables
   * served through the sidecar). The actual predicate is stored and enforced
   * server-side; editing client-side metadata cannot widen access.
   */
  view?: string;
}

/**
 * Non-authoritative display metadata returned by the server describing the
 * saved view definition applied to a server-backed layer (issue #1675).
 */
export interface SavedViewMetadata {
  /** Server-configured name of the saved view. */
  name: string;
  /** Human-readable display label for the saved view. */
  label?: string;
  /** Optional description provided by the server administrator. */
  description?: string;
  /** Human-readable summary of the server-enforced filter predicate. */
  filterSummary: string;
  /** Whether an attribute WHERE predicate is enforced by the view. */
  hasAttributeFilter?: boolean;
  /** Whether a spatial predicate (bbox or clip polygon) is enforced by the view. */
  hasSpatialFilter?: boolean;
  /** Whether the view restricts rows to features created by the authenticated caller. */
  ownFeaturesOnly?: boolean;
  /** Whether the current caller holds a role exempt from own-features-only filtering. */
  ownFeaturesExempt?: boolean;
  /** Creator column matched against the authenticated caller when ownFeaturesOnly is true. */
  creatorColumn?: string;
  /** Optional field allowlist enforced by the server view. */
  fields?: string[];
  /** Optional capability restrictions enforced by the server view. */
  capabilities?: Partial<LayerCapabilityFlags>;
  /** Always true: reminds UI surfaces that enforcement lives on the server. */
  enforcedServerSide: true;
}

/**
 * Application privilege identifiers defining discrete capabilities in GeoLibre.
 */
export type AppPrivilege =
  | "layers:edit"
  | "layers:add-remote"
  | "layers:add-local"
  | "processing:run"
  | "processing:sidecar"
  | "project:save"
  | "project:share"
  | "project:share-public"
  | "plugins:install"
  | "assistant:use"
  | "connections:manage"
  | "export:data"
  | "export:image"
  | "settings:manage";

/**
 * Standard named roles bundling application privileges.
 */
export type AppRole = "viewer" | "editor" | "publisher" | "administrator" | "custom";

/**
 * Ephemeral application capabilities state defining the active role, effective privileges,
 * and optional restriction reason for the current session/deployment.
 */
export interface AppCapabilities {
  /**
   * The assigned application role. `custom` once an ad-hoc `grantAppPrivilege` /
   * `revokeAppPrivilege` has moved the set away from the bundle a named role
   * defines, so the role never claims a shape the privileges do not have.
   */
  role: AppRole;
  /** List of granted privileges for the active role or custom configuration. */
  privileges: AppPrivilege[];
  /**
   * Optional human-readable reason covering the whole set (e.g. "Action disabled
   * by deployment policy"), used for any privilege without its own.
   */
  reason?: string;
  /**
   * Per-privilege reasons, and why they exist: two privileges can be withheld by
   * different causes — a role bundle plus a licence limit, say — and a single
   * `reason` would make the second revocation relabel the first, so every gate
   * would explain itself with whichever cause happened to be recorded last.
   * Takes precedence over `reason` for the privileges it names.
   */
  privilegeReasons?: Partial<Record<AppPrivilege, string>>;
}

export interface GeoLibreLayer {
  id: string;
  name: string;
  type: LayerType;
  source: Record<string, unknown>;
  visible: boolean;
  opacity: number;
  style: LayerStyle;
  metadata: Record<string, unknown>;
  beforeId?: string;
  geojson?: FeatureCollection;
  /**
   * Optional binary GeoArrow representation for high-performance vector rendering,
   * zero-copy Web Worker vector tiling, and compact in-memory storage.
   */
  geoarrow?: GeoArrowBatch;
  /**
   * Out-of-store handle referencing an immutable {@link GeoArrowBatch} held in
   * the runtime vector dataset registry, keeping bulk typed arrays out of
   * Zustand and undo/redo snapshots. Runtime-only; omitted from project files.
   */
  datasetId?: string;
  /**
   * Declarative reactive derivation specification (vector tool, parameterized
   * DuckDB SQL query, or Model Builder graph). When present with `autoUpdate`
   * enabled, changes to upstream layers or bound project `appParameters`
   * automatically recompute this layer's features in topological order.
   */
  derivation?: LayerDerivation;
  /** A SQL Server write needs a successful table reread before it may be submitted again. */
  mssqlWritebackPending?: boolean;
  /**
   * Explicit capability set for the layer (query, create, update, delete, export)
   * and optional server-stored saved view reference (`capabilities.view`).
   * Unset capabilities default to the inferred behavior for the layer's source kind.
   */
  capabilities?: LayerCapabilities;
  /**
   * Server-provided summary of the active saved view definition for honest UI
   * display (issue #1675). Only applies to server-backed per-request layers;
   * modifying this client-side copy never widens server enforcement.
   */
  savedView?: SavedViewMetadata;
  /**
   * Automatic editor tracking configuration for feature creation/updates.
   */
  editorTracking?: EditorTrackingConfig;
  /**
   * Field-level visibility overrides. Fields marked as "excluded" are physically
   * removed from the data during export and sharing.
   */
  fieldVisibility?: Record<string, FieldVisibility>;
  /**
   * Per-field edit-widget, constraint, and visibility configuration authored
   * in the Attribute Form designer. Applied by the attribute editing surfaces
   * (attribute table inline editor, Field Collection capture form); persists
   * with the project like {@link joins}.
   */
  attributeForm?: AttributeFormConfig;
  /**
   * Popup and hover-tooltip design for this layer, authored in the Style
   * panel's Popup section. Absent means the default full-property dump.
   */
  popup?: LayerPopupConfig;
  /**
   * User-authored catalog metadata (title, abstract, keywords, license,
   * contact, lineage, temporal extent, links), edited in the layer's Metadata
   * dialog. Absent when nothing has been entered; an empty record is never
   * written to a project file.
   */
  descriptiveMetadata?: LayerDescriptiveMetadata;
  /**
   * Persistent attribute joins applied to this layer's features, in order.
   * The joined columns are materialized into `geojson` feature properties (so
   * the attribute table, Expression Builder, styling, and labels all see them)
   * and re-derived whenever the layer's or a join table's data changes.
   */
  joins?: LayerJoin[];
  /**
   * Expression-backed virtual fields computed for this layer's features, in
   * order. Applied after joins (so an expression can read joined columns) and
   * materialized into `geojson` feature properties; re-derived whenever the
   * layer's data changes. See {@link LayerVirtualField}.
   */
  virtualFields?: LayerVirtualField[];
  /**
   * Transient MapLibre filter expression applied on top of every rendered
   * sub-layer's geometry filter. The Time Slider plugin sets this on a bound
   * vector layer so scrubbing the timeline narrows the visible features to the
   * current time window, while the layer's own styling and opacity stay
   * untouched. It is derived from the slider's current date, so it is NOT
   * persisted (stripped by `prepareLayerForSave`); the binding config lives in
   * `metadata.timeBinding` and the filter is recomputed live on the next
   * activation. `undefined` means no time filter is applied.
   */
  timeFilter?: unknown[];
  /** Transient MapLibre expression applied by the iframe embed API. */
  embedFilter?: unknown[];
  /**
   * Project-persisted boolean MapLibre expression that narrows the features
   * rendered for this layer. Unlike a selection, this leaves the source data
   * intact and keeps non-matching features hidden until the filter is cleared.
   * It is composed with transient filters, quick filters, and rule visibility
   * by the map renderers.
   */
  filterExpression?: unknown[];
  /**
   * Data-driven filter controls authored in the layer's Quick Filters section
   * (issue #2114). Unlike {@link timeFilter} and {@link embedFilter} this is
   * persisted control *state*, not a compiled expression: `@geolibre/map`
   * compiles it at sync time (see `compileQuickFilters`) and combines the
   * result with the transient filters and the rule-based visibility filter, so
   * a host page's filter and a user's filter narrow the layer together.
   */
  quickFilters?: LayerQuickFilter[];
  /**
   * Floor picker link (issue #3341). Persisted control state: the picker
   * compiles it into the layer's filter alongside {@link filterExpression} and
   * {@link quickFilters}, so it narrows the layer together with the Time Slider
   * window and every other filter.
   */
  levelFilter?: LayerLevelFilter;
  sourcePath?: string;
  /**
   * Id of the {@link LayerGroup} this layer belongs to, or `undefined` when the
   * layer sits at the top level of the layer panel. Layers sharing a `groupId`
   * are kept contiguous in the store's flat `layers` array so the group renders
   * as one block; see `@geolibre/core`'s `layer-groups` helpers.
   */
  groupId?: string;
  /**
   * Project-persisted connection policy for reloadable layers. Runtime timers
   * are reconstructed from this record when a project opens.
   */
  connection?: LayerConnection;
  /**
   * Project-persisted streaming subscription configuration for `"streaming"`
   * layers (WebSocket, SSE, MQTT, OGC SensorThings).
   */
  streaming?: StreamingLayerConfig;
}

/**
 * Options for {@link AppState.addTileLayer}: a native raster tile layer (XYZ,
 * WMS, or WMTS) that appears in the Layers panel and persists with the project,
 * just like a layer added through the Add Data dialog. Mirrors the raster
 * `source` fields MapLibre understands so an external plugin can register tile
 * layers without touching the map directly.
 */
export interface AddTileLayerOptions {
  /**
   * One or more XYZ tile URL templates (with `{x}`/`{y}`/`{z}` placeholders).
   * At least one non-empty template is required, or the layer renders nothing.
   */
  tiles: string[];
  /**
   * Layer discriminator, controlling how the layer is labelled and (for WMS)
   * dev-server proxied. Defaults to `"xyz"`. The layer's `source.type` is
   * always `"raster"`, so any other value (such as `"vector-tiles"` from an
   * untyped JS caller) throws rather than persisting a mislabelled source.
   */
  type?: "xyz" | "wms" | "wmts" | "raster";
  /** Service or base URL recorded on the source for display and restore. */
  url?: string;
  /** Tile size in pixels (default 256). */
  tileSize?: number;
  /** Attribution string shown in the map's attribution control. */
  attribution?: string;
  /** Visible extent as `[west, south, east, north]` in WGS84 degrees. */
  bounds?: [number, number, number, number];
  /** Minimum zoom at which tiles are requested. */
  minzoom?: number;
  /** Maximum zoom at which tiles are requested. */
  maxzoom?: number;
  /**
   * Tile y-axis scheme. `"tms"` flips the row. A `{-y}` token is a separate
   * flip and does not set this field; the two flips cancel when a tile is
   * requested. Defaults to `"xyz"`.
   */
  scheme?: "xyz" | "tms";
  /** Initial visibility (default true). */
  visible?: boolean;
  /** Initial opacity in [0, 1] (default 1). */
  opacity?: number;
  /**
   * Extra source fields merged onto the layer's `source` (e.g. the WMS
   * `layers`/`styles`/`format` recorded for restore). The required `type`,
   * `tiles`, and `tileSize` always win over keys supplied here.
   */
  source?: Record<string, unknown>;
  /** Extra metadata merged onto the layer record. */
  metadata?: Record<string, unknown>;
}

/**
 * A named, collapsible folder in the layer panel that organizes a contiguous
 * run of layers. Groups may be nested by referencing another group as their
 * parent; the root groups omit `parentId`.
 *
 * The group's `visible` flag and `opacity` multiplier are folded into each
 * child layer's effective render state by `applyGroupEffects` before the map
 * syncs, so children keep their own stored `visible`/`opacity` values.
 */
export interface LayerGroup {
  id: string;
  name: string;
  /** Parent folder id, or undefined when this folder is at the panel root. */
  parentId?: string;
  /** When true, the group's children are hidden in the panel (not on the map). */
  collapsed: boolean;
  /** Group-level visibility; ANDed with each child layer's own visibility. */
  visible: boolean;
  /** Group-level opacity in [0, 1]; multiplied into each child's opacity. */
  opacity: number;
}

/**
 * Metadata `sourceKind` marking a live SQL query layer: a GeoJSON-backed layer
 * created from a SQL Workspace result whose DuckDB statement is stored on the
 * layer metadata and re-executed on refresh. Defined here so the desktop app
 * (which owns the query/refresh logic) and `@geolibre/plugins` (which excludes
 * these layers from in-place geometry editing) share one value.
 */
export const SQL_QUERY_SOURCE_KIND = "sql-query";

/**
 * Metadata `sourceKind` marking a NetCDF/HDF grid baked into an `image` overlay,
 * as opposed to the KML ground overlays that otherwise use that layer type.
 *
 * Defined here so `@geolibre/map` (which must not run its feature-query identify
 * on these) and the desktop app (which owns the symbology panel, the pixel
 * readout, and the spectral profile) share one value.
 */
export const NETCDF_IMAGE_SOURCE_KIND = "netcdf-image";

/**
 * Metadata `sourceKind` marking an ArcGIS ImageServer drawn as a `raster` layer.
 *
 * Defined here so the plugin that adds these layers and `@geolibre/map` (whose
 * Identify reads their pixel values through the service's `/identify`) share
 * one value.
 */
export const ARCGIS_IMAGE_SERVICE_SOURCE_KIND = "arcgis-image-service";

/**
 * Metadata `sourceKind` marking a Microsoft Planetary Computer raster layer
 * (one STAC item, or a mosaic of many) drawn by the Planetary Computer panel.
 *
 * Defined here so the plugin that adds these layers, the Layer Library's
 * restore dispatch, and `@geolibre/map` (whose Identify reads their pixel
 * values through the application's raster bridge) share one value.
 */
export const PLANETARY_COMPUTER_SOURCE_KIND = "planetary-computer-raster";

/**
 * Whether a layer is a Planetary Computer raster the panel's control draws.
 *
 * @param layer - The layer to test.
 * @returns True for a control-drawn Planetary Computer item or mosaic layer.
 */
export function isPlanetaryComputerLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "raster" &&
    layer.metadata.sourceKind === PLANETARY_COMPUTER_SOURCE_KIND &&
    layer.metadata.externalNativeLayer === true
  );
}

/**
 * Detect a DuckDB query layer rendered through the plugin's external deck.gl
 * overlay. Shared by `@geolibre/map`, `@geolibre/plugins`, and the desktop
 * app so the detection criteria cannot drift.
 */
export function isDuckDBQueryLayer(
  layer: Pick<GeoLibreLayer, "metadata" | "type"> | undefined,
): boolean {
  return (
    layer?.type === "duckdb-query" &&
    layer.metadata.sourceKind === "duckdb-query" &&
    layer.metadata.externalDeckLayer === true
  );
}

export interface MapViewState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  bbox?: [number, number, number, number];
}

/**
 * Multi-map (split/grid) support. The workspace can show several map panes in a
 * `rows x cols` grid. Pane 0 is always the *primary* map: it keeps the existing
 * single-map wiring (the global `mapView` + `basemap*` fields, the layer/style
 * panels, plugins, deck.gl). Panes 1..N are *secondary* maps described by
 * `SecondaryMapView` records: every pane shares the same basemap and the same
 * `layers`, but each secondary pane may override which layers are visible so
 * different panes can show different layers. When `syncView` is on,
 * panning/zooming any pane mirrors the camera to every other pane.
 */
export interface MapGridLayout {
  /** Grid rows (>= 1). */
  rows: number;
  /** Grid columns (>= 1). `rows * cols` is the total number of panes. */
  cols: number;
  /** When true, all panes share a synchronized camera. */
  syncView: boolean;
}

/**
 * Which engine draws a map pane.
 *
 * `"maplibre"` is the 2D MapLibre GL map that owns the app's plugin, styling,
 * and deck.gl integrations. `"cesium"` is the 3D globe (see `CesiumCanvas`),
 * which renders the same shared store state — camera, basemap, layers, group
 * effects — through CesiumJS. `"mapbox"` is Mapbox GL JS and `"arcgis"` the
 * ArcGIS Maps SDK for JavaScript, loaded from Esri's CDN at runtime (see
 * `ArcgisCanvas`); both draw the same store state through their own engines.
 *
 * Used both for secondary panes ({@link SecondaryMapView.viewKind}) and for the
 * primary workspace ({@link GeoLibreProject.primaryRenderer}), so the two never
 * drift apart.
 */
export type MapRendererKind = "maplibre" | "cesium" | "mapbox" | "arcgis";

/**
 * The engine that draws the primary map area when a project says nothing. The
 * 2D map: it is the renderer every tool, plugin, and panel is wired to, so an
 * existing project (and a new one) opens exactly as it always did.
 */
export const DEFAULT_PRIMARY_RENDERER: MapRendererKind = "maplibre";

/**
 * A non-primary map pane: shares the primary map's basemap and layers, with its
 * own camera and per-layer visibility overrides.
 */
export interface SecondaryMapView {
  /** Stable id, used as the React key and the sync-group registration id. */
  id: string;
  view: MapViewState;
  /** Optional user-entered label shown on the pane (e.g. a date or scenario). */
  label?: string;
  /**
   * Which rendering engine draws this pane. Defaults to `"maplibre"` (the 2D
   * map) when absent, so existing projects and panes are unchanged. `"cesium"`
   * renders a 3D globe (see {@link CesiumCanvas}) over the same shared layers.
   */
  viewKind?: MapRendererKind;
  /**
   * Per-layer visibility overrides keyed by layer id. A layer absent from this
   * map inherits the primary map's visibility (`layer.visible`); an entry forces
   * the layer visible (`true`) or hidden (`false`) in this pane only.
   */
  layerVisibility: Record<string, boolean>;
}

/** The default single-map grid (one pane, sync enabled so it turns on cleanly). */
export const DEFAULT_MAP_GRID_LAYOUT: MapGridLayout = {
  rows: 1,
  cols: 1,
  syncView: true,
};

/** Maximum rows or columns in the map grid (so at most a 4x4 = 16-pane grid). */
export const MAX_MAP_GRID_DIM = 4;

/**
 * Live multi-user collaboration (issue #307). These types describe the
 * *ephemeral* session state the store holds while a live session is active. It
 * is intentionally never written to the `.geolibre.json` project file (the
 * `project.ts` serializers never read it) and never tracked in undo history (the
 * store's `partialize` never lists it), so it resets cleanly on reload.
 */
export type CollaborationRole = "host" | "guest";

/** Whether guests may edit (`co-edit`) or only watch (`view-only`). */
export type CollaborationMode = "view-only" | "co-edit";

export interface ParticipantIdentity {
  provider: string;
  userId: string;
  username: string;
}

export interface CollabInvite {
  token: string;
  role: CollaborationMode;
  createdAt: number;
  maxUses?: number;
  useCount: number;
  revoked: boolean;
}

export interface CollaborationParticipant {
  clientId: string;
  displayName: string;
  color: string;
  role: CollaborationRole;
  /**
   * Host-set per-participant edit override (#754). `null` follows the session
   * `mode`; `true`/`false` pins this participant to can-edit / view-only. Always
   * `null` for the host (the host can always edit).
   */
  editOverride: boolean | null;
  /** Optional account identity when signed-in identity binding is enabled. */
  identity?: ParticipantIdentity | null;
}

/** A remote participant's live cursor + viewport, used to render presence. */
export interface CollaborationPresence {
  displayName: string;
  color: string;
  cursor?: { lng: number; lat: number } | null;
  view?: MapViewState | null;
}

/** One in-session chat message (#754). Ephemeral; never persisted to a project. */
export interface CollaborationChatMessage {
  /** Server-assigned id (stable React key / dedupe). */
  id: string;
  /** clientId of the author. */
  clientId: string;
  displayName: string;
  color: string;
  text: string;
  /** Optional map coordinate the author attached; clickable to recenter. */
  coordinate?: { lng: number; lat: number } | null;
  /** Server-assigned epoch-ms timestamp. */
  ts: number;
}

export interface CollaborationState {
  /** True once connected and joined to a session. */
  isActive: boolean;
  /** True while connecting/reconnecting (UI shows a spinner). */
  connecting: boolean;
  sessionId: string | null;
  clientId: string | null;
  role: CollaborationRole | null;
  mode: CollaborationMode;
  selfName: string;
  selfColor: string;
  participants: CollaborationParticipant[];
  /** Remote presence keyed by participant clientId (never includes self). */
  presence: Record<string, CollaborationPresence>;
  /** When true, this participant's camera follows the host's viewport. */
  followHost: boolean;
  /** Recent session chat, oldest first, capped to a bounded window (#754). */
  chat: CollaborationChatMessage[];
  /** Session flag requiring participants to be signed in. */
  requireIdentity: boolean;
  /**
   * Whether the connected relay has an identity issuer configured. False (the
   * default) means it cannot verify a sign-in, so the host UI hides the
   * "require a signed-in account" toggle instead of offering a gate that would
   * lock every guest out.
   */
  identitySupported: boolean;
  /** Layer IDs marked locked by the host. */
  lockedLayerIds: string[];
  /** Active session invites minted by host. */
  invites: CollabInvite[];
  /** Last human-readable error, surfaced in the Collaborate dialog. */
  error: string | null;
}

/** Map projection the renderer uses. Mirrors the GlobeControl toggle. */
export type MapProjection = "globe" | "mercator";

/**
 * Unit system the scale bar reports distances in. `"metric"` uses m/km,
 * `"imperial"` uses ft/mi, and `"nautical"` uses nautical miles.
 */
export type MapScaleUnit = "metric" | "imperial" | "nautical";

export interface MapPreferences {
  /** Project-specific GeoEditor form fields and automatic popup preference. */
  geoEditor?: GeoEditorSettings;
  restrictBounds: boolean;
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  maxPitch: number;
  renderWorldCopies: boolean;
  projection: MapProjection;
  /**
   * Celestial body / ellipsoid the project's coordinates describe (keys into the
   * ellipsoid registry in `@geolibre/core`). Drives measurement radii and pairs
   * with planetary basemaps. Defaults to `"earth"` (WGS 84).
   */
  ellipsoidId: string;
  /**
   * Unit system the scale bar displays. Defaults to `"metric"`; switch to
   * `"imperial"` for feet/miles or `"nautical"` for nautical miles.
   */
  scaleUnit: MapScaleUnit;
  /**
   * Whether the status bar resolves and shows the ground elevation under the
   * pointer (issue #1813). **Defaults to `false`**: with 3D terrain off the
   * lookup falls back to the public Open-Meteo service, so hovering would send
   * coordinates off the device for a readout the user never asked for. Toggled
   * from Controls -> Elevation.
   */
  showPointerElevation: boolean;
  /** Whether the built-in 3D terrain control and terrain surface are enabled. */
  terrainEnabled: boolean;
  /**
   * Optional Cesium Ion terrain asset used by the globe when terrain is enabled.
   * Ignored by 2D renderers; absent means the renderer's normal global source.
   */
  terrainIonAssetId?: number;
  /**
   * Vertical exaggeration of the 3D terrain, as set in Terrain settings.
   * Absent means the renderer default (1).
   */
  terrainExaggeration?: number;
  /**
   * HTTP(S) URL of the Cloud Optimized GeoTIFF DEM the 3D terrain is drawn
   * from. Absent means the renderer's built-in global terrain. A DEM opened
   * from a local file has no URL to save, so it is not kept.
   */
  terrainSource?: string;
  /**
   * Whether a custom terrain DEM is surrounded by the global terrain, so it
   * does not stand as a raised block with vertical walls (#3470). Absent means
   * the default for the source: on for a DEM read from a URL, off for a local
   * file, which should not send requests off the device unasked.
   */
  terrainFillOutside?: boolean;
  /** Mapbox-only style. New projects use Streets; absent follows the shared basemap. */
  mapboxStyleUrl?: string;
  /**
   * ArcGIS-only basemap: an Esri basemap style id (`arcgis/streets`,
   * `arcgis/imagery`, `osm/standard`, ...). New projects use Streets. Absent
   * follows the shared basemap, translated to tiles the SDK can draw; the id
   * is also set aside when no ArcGIS API key is configured, since Esri's
   * basemap styles service requires one.
   */
  arcgisBasemap?: string;
  /**
   * ArcGIS-only projection of the flat map, as a WKID the ArcGIS Maps SDK
   * resolves (`54099` Spilhaus, `54030` Robinson, ...). Absent means Web
   * Mercator. Vector layers are reprojected on the client; tiled layers and
   * basemaps cannot be, so they do not draw in another projection. The globe
   * (a `SceneView`) ignores it. See `arcgis-projection.ts`.
   */
  arcgisWkid?: number;
  /**
   * Coordinate reference system of the flat MapLibre map (issue #1128): a
   * preset id from `MAP_CRS_PRESETS` (polar and simple-cylindrical grids of
   * Earth, the Moon, Mars and other bodies) or `"EPSG:<code>"`. Absent means
   * the default Web Mercator map or globe. Tiles are not reprojected, so only
   * GeoJSON, image/video overlays and WMS or ArcGIS export layers (asked for
   * each tile's box in this CRS) draw; XYZ, vector tile and plugin layers are
   * set aside, and the globe and terrain are off. See `map-crs.ts`.
   */
  mapCrs?: string;
  /** Cesium imagery override; absent follows the shared project basemap. */
  cesiumBasemap?: import("./cesium-imagery").CesiumBasemapId;
  /**
   * Notation the status bar reports the pointer coordinate in: `"dd"` decimal
   * degrees (default), `"dms"` degrees/minutes/seconds, `"ddm"` degrees and
   * decimal minutes, `"utm"` zone easting/northing, `"mgrs"`/`"usng"` grid
   * references, or `"epsg"` x/y in the CRS named by `coordinateEpsgCode`.
   * Stored as a string rather than a union so `@geolibre/core` does not have to
   * depend on the formatter, which lives with the app's DMS helpers and the
   * Gridlines plugin's UTM projection; the app normalises unknown values to
   * `"dd"`.
   */
  coordinateFormat: string;
  /**
   * EPSG code the `"epsg"` coordinate format projects the pointer into, e.g.
   * `3857` or `32618`. Kept beside `coordinateFormat` rather than inside it so
   * the code survives cycling through the other notations. Absent means the
   * app default (EPSG:3857).
   */
  coordinateEpsgCode?: number;
  /**
   * Whether the map fits to a layer's extent after data is added (Add Data
   * menus, drag-and-drop, file import, tool outputs). Defaults to `true`; turn
   * it off to keep the current view. Explicit "Zoom to layer" actions always
   * fit regardless of this setting.
   */
  zoomToNewLayers: boolean;
  /**
   * Whether directional edge arrows point to selected or related features
   * outside the current map viewport (#3456). Defaults to `false`.
   */
  offscreenFeatureArrows: boolean;
  /**
   * Optional attribute field name used to include unselected features in the
   * same layer that share the selected feature's value when showing off-screen
   * feature arrows (for example, an owner or group column). Absent or empty
   * means only selected features are shown.
   */
  offscreenFeatureRelationField?: string;
}

export interface RuntimeEnvironmentVariable {
  key: string;
  value: string;
  enabled: boolean;
  /**
   * Absent or `true`: the value is a secret (desktop keeps it in the OS
   * keychain; every egress removes it). `false`: an ordinary value saved in the
   * project and kept on share/export.
   */
  secret?: boolean;
}

declare global {
  interface Window {
    // Runtime environment variables published from project preferences. Shared
    // here so the desktop app and plugins type the global from one source.
    __GEOLIBRE_RUNTIME_ENV__?: Record<string, string>;
  }
}

/**
 * Geocoding backend selection persisted in the project. The provider id keys
 * into the geocoding registry in `@geolibre/core`; API keys are stored per
 * provider so switching backends does not discard the others' keys. Empty
 * endpoint overrides fall back to the provider's default endpoints.
 */
export interface GeocodingPreferences {
  providerId: string;
  /** Per-provider API key / access token, keyed by provider id. */
  apiKeys: Record<string, string>;
  /** Optional custom forward endpoint (else the provider default). */
  forwardEndpoint?: string;
  /** Optional custom reverse endpoint (else the provider default). */
  reverseEndpoint?: string;
  /** Contact email sent to identify the client (used by Nominatim). */
  email?: string;
  /** Named organization-hosted ArcGIS GeocodeServer locators. */
  locators?: GeocodingLocator[];
  /** The {@link GeocodingLocator.id} used by the `arcgis-locator` provider. */
  locatorId?: string;
}

/**
 * An organization-hosted ArcGIS GeocodeServer locator. Everything here is
 * nonsecret: the URL is stored without its query string, so a pasted token never
 * reaches the project file, and a secured locator borrows the token of the
 * portal named by `portalUrl` at request time.
 *
 * The capability fields are read from the service's `?f=json` metadata when the
 * locator is checked in Settings; they are absent until then.
 */
export interface GeocodingLocator {
  /** Stable id, unique within the project. */
  id: string;
  /** Display name, e.g. "County Parcel Locator". */
  name: string;
  /** The GeocodeServer base URL, ending in `/GeocodeServer`. */
  url: string;
  /** Portal whose sign-in authorizes this locator, when it is secured. */
  portalUrl?: string;
  /** The single-line input field the locator publishes (usually `SingleLine`). */
  singleLineField?: string;
  /** The structured input fields the locator publishes, in service order. */
  addressFields?: string[];
  /** Whether the service advertises `reverseGeocode`. */
  reverse?: boolean;
  /** Whether the service advertises `suggest`. */
  suggest?: boolean;
  /**
   * The published input field a search string goes to, chosen by the user for
   * a locator whose inputs are structured (an asset or parcel ID field, say).
   * Unset means the single-line field, or the only published field.
   */
  searchField?: string;
}

export interface ProjectPreferences {
  map: MapPreferences;
  environmentVariables: RuntimeEnvironmentVariable[];
  geocoding: GeocodingPreferences;
}

export type ProjectPluginControlPosition =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export interface ProjectPluginState {
  manifestUrls: string[];
  activePluginIds: string[];
  mapControlPositions: Record<string, ProjectPluginControlPosition>;
  settings: Record<string, unknown>;
}

export const DEFAULT_PROJECT_PREFERENCES: ProjectPreferences =
  projectConstants.DEFAULT_PROJECT_PREFERENCES as unknown as ProjectPreferences;

/**
 * A single user override for one legend item, keyed in {@link LegendConfig.overrides}
 * by a stable item key (a layer id for a whole entry, or `${layerId}::${index}`
 * for an individual class within a graduated/categorized entry).
 */
export interface LegendItemOverride {
  /** User-supplied label that replaces the auto-generated one. */
  label?: string;
  /** When true, the item is omitted from the rendered legend. */
  hidden?: boolean;
}

/** Swatch shape for a hand-authored legend item. */
export type LegendCustomShape = "square" | "circle" | "line";

/** One hand-authored legend item: a color swatch plus its label. */
export interface LegendCustomItem {
  /** Display label (e.g. an NLCD class name). */
  label: string;
  /** Swatch color as a CSS color (typically `#rrggbb`). */
  color: string;
  /** Swatch shape; defaults to `"square"`. */
  shape?: LegendCustomShape;
  /**
   * Symbol size in map pixels (circle radius / line width). Carried so that
   * customizing a proportional-symbol entry keeps the graduated sizes it was
   * seeded from instead of flattening every symbol to one size.
   */
  size?: number;
}

/**
 * A hand-authored legend entry. Keyed by layer id it REPLACES that layer's
 * auto-derived classes (the fallback when automatic derivation is wrong or
 * impossible, e.g. a paletted land-cover raster like NLCD); keyed by a
 * `custom:` id it renders as a standalone section not tied to any layer.
 */
export interface LegendCustomEntry {
  /** Optional heading; a layer-keyed entry falls back to the layer name. */
  title?: string;
  /** The items to render, top to bottom. */
  items: LegendCustomItem[];
}

/** Map corner the on-map legend panel docks to. */
export type LegendPanelPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * User customizations for the legend (the on-map Legend panel and the Print
 * Layout legend). The legend itself is always derived from the visible layers'
 * symbology; this record only stores the edits layered on top (title, ordering,
 * per-item rename/hide, hand-authored entries), so it survives layer additions
 * and removals and is persisted in the `.geolibre.json` project.
 */
export interface LegendConfig {
  /** Heading drawn above the legend entries. */
  title: string;
  /** When true, classes are grouped under a per-layer heading. */
  groupByLayer: boolean;
  /**
   * Custom top-level entry order by layer id, top-first. Layer ids not listed
   * keep their default order after the listed ones.
   */
  order: string[];
  /** Per-item overrides keyed by stable item key. */
  overrides: Record<string, LegendItemOverride>;
  /**
   * Hand-authored entries keyed by layer id (replacing that layer's
   * auto-derived classes) or by a standalone `custom:` id. See
   * {@link LegendCustomEntry}.
   */
  customEntries?: Record<string, LegendCustomEntry>;
  /** Whether the on-map Legend panel is open (persisted with the project). */
  panelVisible?: boolean;
  /** Whether the open panel is collapsed to just its header bar. */
  panelCollapsed?: boolean;
  /** Map corner the on-map Legend panel docks to; defaults to `"top-left"`. */
  panelPosition?: LegendPanelPosition;
  /**
   * User-resized panel width in px (via the corner drag handles). Absent means
   * the default width; height absent means auto-fit to content within the map.
   */
  panelWidth?: number;
  /** User-resized panel height in px. See {@link LegendConfig.panelWidth}. */
  panelHeight?: number;
}

// Frozen so the shared singleton can be safely spread (`{ ...DEFAULT_LEGEND_CONFIG }`)
// at call sites without risk of a future in-place mutation corrupting the nested
// `order`/`overrides` references that the spread keeps sharing.
export const DEFAULT_LEGEND_CONFIG: LegendConfig = Object.freeze({
  title: "Legend",
  groupByLayer: true,
  order: Object.freeze([] as string[]) as string[],
  overrides: Object.freeze({} as Record<string, LegendItemOverride>) as Record<
    string,
    LegendItemOverride
  >,
});

/**
 * Camera target captured for a story chapter. `pitch` and `bearing` are
 * optional in memory: a location built in code may omit them, and every engine
 * then keeps that part of the current camera (see `storyLocationView`). A
 * chapter read from a project file or a CSV never omits them: loading fills an
 * absent value with 0 (`normalizeStoryChapter`, `parseStoryMapCsv`), so a file
 * without them still plays north-up and flat, as it always has.
 */
export interface StoryChapterLocation {
  center: [number, number];
  zoom: number;
  pitch?: number;
  bearing?: number;
}

/** Where a chapter's text panel sits over the map. */
export type StoryChapterAlignment = "left" | "center" | "right" | "full";

/** How the map transitions to a chapter's location. */
export type StoryChapterAnimation = "flyTo" | "easeTo" | "jumpTo";

/** A layer opacity change triggered when a chapter is entered or exited. */
export interface StoryLayerOpacityChange {
  /** Stable identity for React list keys; optional for older project files. */
  id?: string;
  /** GeoLibre store layer id whose opacity should change. */
  layerId: string;
  opacity: number;
  /** Transition duration in milliseconds. */
  duration?: number;
}

/** A single scene in a story map. */
export interface StoryChapter {
  id: string;
  title: string;
  description: string;
  /** Optional image shown in the chapter panel (URL or data URI). */
  image?: string;
  alignment: StoryChapterAlignment;
  /** Hide the text panel while still transitioning the map. */
  hidden: boolean;
  location: StoryChapterLocation;
  mapAnimation: StoryChapterAnimation;
  /** Slowly rotate the camera once the transition settles. */
  rotateAnimation: boolean;
  /** Autoplay dwell time after the camera arrives, in seconds (1–3600; default 15). */
  durationSeconds?: number;
  onChapterEnter: StoryLayerOpacityChange[];
  onChapterExit: StoryLayerOpacityChange[];
}

export type StoryInsetPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * A non-chapter intro/outro slide shown before the first or after the last
 * chapter (#998). `"none"` disables it. The remaining modes are:
 * - `"blank"` a solid screen in the panel theme color,
 * - `"black"` a solid black screen,
 * - `"global"` a zoomed-out global view of the map with no text,
 * - `"adjacent"` the camera of the neighboring chapter (the first chapter for
 *   the start slide, the last chapter for the closing slide) with all text and
 *   media hidden, so the presenter can zoom into the full content next.
 */
export type StorySlideMode = "none" | "blank" | "black" | "global" | "adjacent";

/** A start/closing slide that is actually shown (every mode except `"none"`). */
export type StoryActiveSlideMode = Exclude<StorySlideMode, "none">;

/** Story map authored on top of a GeoLibre project. */
export interface StoryMap {
  title: string;
  subtitle: string;
  byline: string;
  footer: string;
  theme: "light" | "dark";
  showMarkers: boolean;
  markerColor: string;
  inset: boolean;
  insetPosition: StoryInsetPosition;
  /**
   * Start the presentation with the chapter itinerary/navigation panel hidden,
   * revealing chapters one at a time instead of listing every upcoming location
   * up front (#995). The presenter still offers a toggle to open the list.
   */
  hideChapterNav: boolean;
  /** Optional intro slide shown before the first chapter (#998). */
  startSlide: StorySlideMode;
  /** Optional closing slide shown after the last chapter (#998). */
  endSlide: StorySlideMode;
  chapters: StoryChapter[];
}

export const DEFAULT_STORY_MAP: StoryMap = projectConstants.DEFAULT_STORY_MAP as StoryMap;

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
export type ModelToolProvider = "vector" | "whitebox";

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
  | "algorithm";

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
}

/** Column-count bounds for the Dashboard panel's widget grid. */
export const MIN_DASHBOARD_COLUMNS = 1;
export const MAX_DASHBOARD_COLUMNS = 6;
export const DEFAULT_DASHBOARD_COLUMNS = 2;

/** The chart a {@link DashboardWidget} draws. Mirrors the attribute Charts
 * panel's types so a widget reuses the same rendering. The `"indicator"` type
 * is a non-chart KPI tile (issue #1381). */
export type DashboardWidgetType =
  | "histogram"
  | "scatter"
  | "bar"
  | "line"
  | "box"
  | "pie"
  | "indicator"
  | "selector"
  | "list";

/** How a bar widget reduces its category groups. */
export type DashboardWidgetAggregation = "count" | "sum" | "mean";

/**
 * One chart in the Dashboard panel: a chart type bound to a layer and the
 * field(s) it plots. Which `field*`/`category`/`aggregation` keys apply depends
 * on `type` (histogram/line/box use `field`; scatter uses `xField`/`yField`;
 * bar uses `category` + `aggregation` and, for sum/mean, `valueField`). Unused
 * keys are simply ignored, so the record stays flat and easy to hand-edit.
 * Saved in the project file so a dashboard reopens with its widgets intact.
 */
/**
 * A saved map view in the Bookmarks panel. Mirrors `MapBookmark` from
 * maplibre-gl-components so the panel can load it unchanged.
 */
export interface ProjectBookmark {
  /** Unique within the project. */
  id: string;
  name: string;
  /** Camera center longitude, -180..180. */
  lng: number;
  /** Camera center latitude, -90..90. */
  lat: number;
  zoom: number;
  /** Camera tilt in degrees, 0..85. */
  pitch: number;
  /** Camera rotation in degrees. */
  bearing: number;
  /** Creation time, milliseconds since the epoch. */
  createdAt: number;
  /** The {@link ProjectBookmarkGroup} it belongs to; absent when ungrouped. */
  groupId?: string;
  /**
   * Host state captured with the view. GeoLibre stores `visibleLayerIds`
   * (the layers to show when the bookmark is opened).
   */
  extra?: Record<string, unknown>;
}

/** A folder in the Bookmarks panel. Folders do not nest. */
export interface ProjectBookmarkGroup {
  id: string;
  name: string;
  /** Whether the folder is collapsed in the panel. */
  collapsed: boolean;
}

export interface DashboardWidget {
  /** Stable id, unique within the project (React key and store key). */
  id: string;
  /** The layer whose features feed this widget. */
  layerId: string;
  /** The chart to draw. */
  type: DashboardWidgetType;
  /** Optional custom title; the panel derives a label from the fields if absent. */
  title?: string;
  /** Optional hex color (`#rgb`/`#rrggbb`) for the chart's marks. Single-series
   * charts use it as the series color; bar/pie use it as the base of a
   * monochromatic ramp. Defaults to the theme primary / multi-color palette. */
  color?: string;
  /** Value field for histogram/line/box. */
  field?: string;
  /** X-axis field for scatter. */
  xField?: string;
  /** Y-axis field for scatter. */
  yField?: string;
  /** Number of bins for a histogram. */
  bins?: number;
  /** Category field for a bar chart. */
  category?: string;
  /** Aggregation for a bar chart (default `count`). */
  aggregation?: DashboardWidgetAggregation;
  /** Value field a bar chart's sum/mean reduces (ignored for `count`). */
  valueField?: string;
  /** Indicator widget: aggregation function for the KPI value (issue #1381).
   * Extends bar aggregation with min, max, and median. */
  indicatorAggregation?: IndicatorAggregation;
  /** Indicator widget: optional prefix (e.g. "€", "$"). */
  prefix?: string;
  /** Indicator widget: optional suffix (e.g. " kg", " ha"). */
  suffix?: string;
  /** Selector widget: whether multiple values can be picked (default false). */
  multiple?: boolean;
  /** List widget: columns to display. */
  listFields?: string[];
  /** List widget: field to sort by. */
  sortBy?: string;
  /** List widget: sort direction (default "desc"). */
  sortDir?: "asc" | "desc";
  /** List widget: max rows to show (default 20). */
  limit?: number;
}

/** Aggregation functions for indicator widgets (issue #1381). Extends the bar
 * widget aggregation with min, max, and median. */
export type IndicatorAggregation = "count" | "sum" | "mean" | "min" | "max" | "median";

/**
 * What slice of a layer's styling a Style Manager entry captures (issue #1294).
 *
 * - `"style"`: the layer's complete {@link LayerStyle} snapshot.
 * - `"symbol"`: fill/stroke/marker/pattern symbology only, so it can restyle a
 *   layer without touching its labels or renderer configuration.
 * - `"labels"`: the {@link LabelStyle} block only.
 * - `"ramp"`: the color ramp + classification settings only (ramp name, class
 *   count, classification scheme), independent of the attribute the target
 *   layer classifies on.
 */
export type StyleLibraryEntryKind = "style" | "symbol" | "labels" | "ramp";

/**
 * One saved, reusable style in the Style Manager library (issue #1294). The
 * payload is a {@link LayerStyle} subset chosen by {@link kind}; applying an
 * entry merges that subset onto the target layer's style. Entries live either
 * in the app-level library (persisted across projects) or embedded in a
 * project file's `styleLibrary` array.
 */
export interface StyleLibraryEntry {
  /** Stable id, used as the IndexedDB/store key; upserts overwrite by id. */
  id: string;
  /** Display name shown in the Style Manager. */
  name: string;
  /** Which style subset {@link style} carries. */
  kind: StyleLibraryEntryKind;
  /** Free-form tags for filtering the library. */
  tags: string[];
  /** The saved {@link LayerStyle} subset (see {@link kind}). */
  style: Partial<LayerStyle>;
  /** ISO timestamp of the last save; empty for built-in presets. */
  updatedAt: string;
}

/**
 * One saved, re-addable layer in the Layer Library (issue #1520) — the "My
 * Data" section of the Browser panel. Stores the layer's **source
 * specification** plus its full presentation state (style, labels, filters,
 * joins, virtual fields, attribute form), deliberately *not* the data, so the
 * library stays small and an entry always reflects the current contents of its
 * source.
 *
 * The exception is a layer whose features exist only in memory (drawn features,
 * processing output) or in a local file: those have no re-fetchable source, so
 * their features are embedded in {@link geojson} behind a size cap. See
 * `layer-library.ts` for how an entry is captured and re-added.
 */
export interface LayerLibraryEntry {
  /** Stable id, used as the IndexedDB/store key; upserts overwrite by id. */
  id: string;
  /** Display name shown in the Browser panel's My Data section. */
  name: string;
  /** ISO timestamp of the last save. */
  addedAt: string;
  /** The layer type to recreate ({@link GeoLibreLayer.type}). */
  layerType: LayerType;
  /** The MapLibre/plugin source spec to recreate the layer from. */
  source: Record<string, unknown>;
  /** The saved layer's complete {@link LayerStyle} (labels included). */
  style: LayerStyle;
  /** Layer opacity in [0, 1]. */
  opacity: number;
  /** The layer metadata the renderers and plugin sync modules key off. */
  metadata: Record<string, unknown>;
  /** Absolute local path, for a layer read from a file on disk. */
  sourcePath?: string;
  /** Persistent attribute joins to reapply. */
  joins?: LayerJoin[];
  /** Expression-backed virtual fields to reapply. */
  virtualFields?: LayerVirtualField[];
  /** Per-field edit-widget/constraint configuration to reapply. */
  attributeForm?: AttributeFormConfig;
  /** Popup/tooltip design to reapply. */
  popup?: LayerPopupConfig;
  /** User-authored catalog metadata to reapply. */
  descriptiveMetadata?: LayerDescriptiveMetadata;
  /**
   * Embedded features, present only for a layer whose source cannot be
   * re-read (in-memory features) or whose local file may be unavailable.
   */
  geojson?: FeatureCollection;
  /**
   * True when the entry can only be re-added by a host that can read
   * {@link sourcePath} — i.e. its features were too large to embed, so the
   * desktop app must re-read the file and the browser build cannot.
   */
  needsLocalFile?: boolean;
}

/** One saved template in the Template Library. */
export interface ProjectTemplateEntry {
  id: string;
  name: string;
  description?: string;
  project: GeoLibreProject;
  createdAt: string;
  updatedAt: string;
}

export interface GeoLibreProject {
  id?: string;
  version: string;
  name: string;
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  /** Custom colour for the Blank background. Null uses the current theme default. */
  blankBackgroundColor?: string | null;
  layers: GeoLibreLayer[];
  /**
   * Layer selected in the Layers panel when the project was saved. Omitted by
   * legacy projects; `null` deliberately restores no active layer.
   */
  selectedLayerId?: string | null;
  /** Named folders that organize the flat `layers` list in the layer panel. */
  layerGroups?: LayerGroup[];
  styles: Record<string, LayerStyle>;
  preferences: ProjectPreferences;
  plugins?: ProjectPluginState;
  /** User customizations for the Print Layout legend. */
  legend?: LegendConfig;
  /**
   * Print Layout composer settings (title, page size, orientation, blocks,
   * atlas). Omitted while the composer is untouched, so projects that never
   * opened it are unaffected (GeoLibre discussion #1992).
   */
  printLayout?: PrintLayoutConfig;
  storymap?: StoryMap;
  /** Saved processing pipelines (batch/model chaining; issue #344). */
  models?: ProcessingModel[];
  /** Recorded processing tool runs (Processing History; issue #1292). */
  processingHistory?: ProcessingRun[];
  /**
   * Object-Based Analysis workbench state and run provenance (issue #3053):
   * settings, classes, and the tool calls, parameters, seeds and engine
   * versions behind the last segmentation, measurement and classification.
   * A versioned JSON object owned by the desktop app; omitted until the
   * workbench is used.
   */
  obia?: Record<string, unknown>;
  /** Saved Dashboard panel chart widgets (issue #401). */
  widgets?: DashboardWidget[];
  /** Project-level reactive controls (sliders, dropdowns, toggles, date ranges, AOI) for parameterized apps. */
  appParameters?: AppParameter[];
  /**
   * Saved map views (the Bookmarks panel), in panel order. Omitted when there
   * are none. Before #2869 these lived only in the browser's localStorage.
   */
  bookmarks?: ProjectBookmark[];
  /** Folders the {@link bookmarks} are organized into. Omitted when none. */
  bookmarkGroups?: ProjectBookmarkGroup[];
  /** Number of columns in the Dashboard widget grid; omitted when default. */
  dashboardColumns?: number;
  /**
   * Multi-map grid layout; omitted (single 1x1 pane) for default projects so
   * legacy readers and single-map files are unaffected.
   */
  mapLayout?: MapGridLayout;
  /**
   * Secondary map panes (everything past the primary pane). Omitted when the
   * grid is a single pane. The primary pane uses the top-level `mapView` /
   * `basemap*` fields.
   */
  secondaryMapViews?: SecondaryMapView[];
  /** User-entered label for the primary pane; omitted when empty. */
  primaryMapLabel?: string;
  /**
   * Which engine draws the primary map area (issue #2217). Omitted for the
   * default 2D map, so every project written before this existed — and every
   * project that never leaves MapLibre — is byte-identical to before. A project
   * saved as `"cesium"` reopens directly on the 3D globe.
   *
   * This is independent of {@link mapLayout}: a 1x1 workspace can be either
   * renderer, and a multi-pane grid can still mix the two through each pane's
   * {@link SecondaryMapView.viewKind}.
   */
  primaryRenderer?: MapRendererKind;
  /**
   * Project-scoped Style Manager entries (issue #1294), so a project can carry
   * its reusable styles to teammates. Omitted when empty; the app-level
   * library is persisted outside the project file and never serialized here.
   */
  styleLibrary?: StyleLibraryEntry[];
  /** Anchored review comments on map points or features (issue #1518). */
  comments?: ProjectComment[];
  /**
   * Interaction state applied when the project opens: the Identify target and
   * which map controls and toolbar panels start shown (issue #2688). Written by
   * the Python `geolibre` package from `set_identify` / `show_control`, so a
   * saved or HTML-exported notebook map opens the way it was set up. Omitted
   * by default; the app keeps what it loaded and writes it back unchanged.
   */
  interaction?: ProjectInteraction;
  metadata: Record<string, unknown>;
}

/**
 * Startup interaction state carried by a project (see
 * {@link GeoLibreProject.interaction}).
 */
export interface ProjectInteraction {
  /**
   * Identify target on open: a layer id, `"all"` for every visible queryable
   * layer, a list of layer ids to identify only those, or `null` for off.
   */
  identify?: string | string[] | null;
  /**
   * Map control or toolbar panel name (`"search"`, `"bookmark"`, `"globe"`,
   * ...) to whether it starts shown, or to a {@link ProjectControlSetting}
   * that also carries the control's options. Unknown names are ignored on open.
   */
  controls?: Record<string, boolean | ProjectControlSetting>;
}

/**
 * A control's startup state with options, for example
 * `{ "visible": true, "collapsed": true, "distanceUnit": "feet" }` for the
 * Measure panel (issue #3241). Measure takes `collapsed`, `distanceUnit` and
 * `areaUnit`; Minimap takes `collapsed`, `zoomOffset`, `width` and `height`.
 */
export interface ProjectControlSetting {
  /** Whether the control starts shown. */
  visible: boolean;
  /** Control-specific options; the app validates them when it applies them. */
  [option: string]: string | number | boolean;
}

export type CommentAnchor =
  | { type: "point"; lngLat: [number, number] }
  | { type: "feature"; layerId: string; featureId: string | number; lngLat?: [number, number] };

export interface CommentAuthor {
  name: string;
  color: string;
}

export interface CommentReply {
  id: string;
  author: CommentAuthor;
  body: string;
  createdAt: string;
}

export interface ProjectComment {
  id: string;
  anchor: CommentAnchor;
  author: CommentAuthor;
  body: string;
  createdAt: string;
  resolved: boolean;
  replies: CommentReply[];
}

export interface RecentProjectEntry {
  path: string;
  name: string;
  openedAt: string;
}

/**
 * Size at or above which a local vector file is read through DuckDB instead of
 * the in-memory JavaScript readers, and the feature count above which the user
 * is asked before every feature is materialized as GeoJSON.
 *
 * These live in core so the desktop loaders (`duckdb-vector-guard.ts`) and the
 * Add Vector Layer panel (`@geolibre/plugins`, which configures the
 * `maplibre-gl-vector` control's `autoThreshold`) switch strategy at the *same*
 * numbers. Before they were unified the two entry points disagreed — the panel
 * tiled at 25 MB / 50k while drag-and-drop stayed in memory to 100 MB — so the
 * same file behaved differently depending on how it was added, and no single
 * number could be documented.
 */
export const DUCKDB_VECTOR_ROUTE_BYTES = 100 * 1024 * 1024; // 100 MB
export const DUCKDB_VECTOR_FEATURE_WARN_COUNT = 100_000;

/** A collection whose coordinates cannot be WGS84 longitude/latitude. */
export interface NonGeographicCoordinates {
  /** How many coordinates were inspected. */
  sampled: number;
  /** The largest |x| seen — a longitude may not exceed 180. */
  maxAbsX: number;
  /** The largest |y| seen — a latitude may not exceed 90. */
  maxAbsY: number;
}

const MAX_WGS84_LON = 180;
const MAX_WGS84_LAT = 90;

/**
 * Detect a collection that declares (or is assumed to be) WGS84 but carries
 * projected coordinates — the failure mode where a layer loads cleanly, appears
 * in the Layers panel, and renders nowhere because its "longitude" is a easting
 * in metres or feet.
 *
 * GeoLibre honours whatever CRS a file declares, so a file that declares
 * `CRS84`/`GCS_WGS_1984` while holding State Plane or Albers coordinates is
 * passed through untouched and lands off the map with no error. Callers use
 * this to warn instead of failing silently; it does not guess the true CRS,
 * which only the user knows.
 *
 * Sampling stops at `sampleLimit` coordinates: out-of-range values are a
 * property of the whole file, so a prefix is enough and a 3-million-coordinate
 * collection is not walked twice.
 *
 * @returns Details when a coordinate is out of geographic range, else null.
 */
export function detectNonGeographicCoordinates(
  geojson: GeoJSON.FeatureCollection | undefined,
  sampleLimit = 1000,
): NonGeographicCoordinates | null {
  if (!geojson?.features?.length) return null;
  let sampled = 0;
  let maxAbsX = 0;
  let maxAbsY = 0;
  let offending = false;

  const visit = (coords: unknown): void => {
    if (sampled >= sampleLimit || !Array.isArray(coords)) return;
    if (typeof coords[0] === "number" && typeof coords[1] === "number") {
      const x = Math.abs(coords[0]);
      const y = Math.abs(coords[1]);
      sampled += 1;
      // Gated on finiteness for the same reason as `offending` below: an
      // Infinity would otherwise be reported as the offending magnitude in the
      // warning, hiding the real out-of-range value.
      if (Number.isFinite(x) && x > maxAbsX) maxAbsX = x;
      if (Number.isFinite(y) && y > maxAbsY) maxAbsY = y;
      // NaN/Infinity are a different defect (a broken file, not a CRS mismatch),
      // so only finite out-of-range values count.
      if (Number.isFinite(x) && Number.isFinite(y) && (x > MAX_WGS84_LON || y > MAX_WGS84_LAT)) {
        offending = true;
      }
      return;
    }
    for (const part of coords) {
      if (sampled >= sampleLimit) return;
      visit(part);
    }
  };

  for (const feature of geojson.features) {
    if (sampled >= sampleLimit) break;
    const geometry = feature?.geometry as {
      coordinates?: unknown;
      geometries?: { coordinates?: unknown }[];
    } | null;
    // A GeometryCollection holds its coordinates one level down, under
    // `geometries[]`, so it has no `coordinates` of its own to visit.
    if (geometry?.coordinates !== undefined) visit(geometry.coordinates);
    else if (Array.isArray(geometry?.geometries)) {
      for (const member of geometry.geometries) {
        if (sampled >= sampleLimit) break;
        if (member?.coordinates !== undefined) visit(member.coordinates);
      }
    }
  }

  return offending ? { sampled, maxAbsX, maxAbsY } : null;
}
