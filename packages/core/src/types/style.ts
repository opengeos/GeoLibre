import type { FeatureCollection } from "geojson";
import type { GeoArrowBatch } from "../geoarrow";
import projectConstants from "../project-constants.json";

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
 * hull, a buffer, or an arrow at its centroid) is drawn as an extra symbol over
 * the layer's normal symbology. `"centroid"` and `"arrow"` derive points; the
 * rest derive polygons.
 */
export type GeometryGeneratorType =
  | "none"
  | "centroid"
  | "bounding-box"
  | "convex-hull"
  | "buffer"
  | "arrow";

/**
 * What the `"arrow"` generator's arrows point at. `"sides"` leans them to the
 * right for a positive value and to the left for a negative one, `"vertical"`
 * points them up or down, and `"bearing"` reads each feature's direction from
 * {@link LayerStyle.geometryGeneratorArrowBearingProperty}.
 */
export type GeometryGeneratorArrowDirection = "sides" | "vertical" | "bearing";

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
  /**
   * How else a category is written in the data, differing from {@link value}
   * only by surrounding spaces. MapLibre cannot trim, so each one is matched.
   */
  spellings?: string[];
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
  /**
   * Attribute the `"arrow"` generator draws: its size sets each arrow's length,
   * its sign the color. An empty string draws no arrows, and a feature whose
   * value is missing, not a number, or too near zero for the scale gets none.
   */
  geometryGeneratorArrowProperty: string;
  /**
   * The value, ignoring its sign, that gets the longest arrow. Lengths grow in
   * proportion from zero, and larger values stop at the longest arrow.
   */
  geometryGeneratorArrowMaxValue: number;
  /** Length in pixels of the longest arrow. */
  geometryGeneratorArrowMaxLength: number;
  /** Width in pixels of the arrows' shafts. The heads grow with it. */
  geometryGeneratorArrowWidth: number;
  /** What the arrows point at. See {@link GeometryGeneratorArrowDirection}. */
  geometryGeneratorArrowDirection: GeometryGeneratorArrowDirection;
  /**
   * Attribute with each arrow's direction in degrees clockwise from north, for
   * the `"bearing"` direction. A feature without a number there gets no arrow.
   */
  geometryGeneratorArrowBearingProperty: string;
  /**
   * The bearing names where the flow comes from, as wind directions do, so the
   * arrows point the opposite way.
   */
  geometryGeneratorArrowBearingFrom: boolean;
  /** Color (6-digit hex) of the arrows for positive values. */
  geometryGeneratorArrowPositiveColor: string;
  /** Color (6-digit hex) of the arrows for negative values. */
  geometryGeneratorArrowNegativeColor: string;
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
