import { normalizeHexColor } from "./color-ramp";
import {
  DEFAULT_LAYER_STYLE,
  styleValue,
  type GeometryGeneratorArrowDirection,
  type LayerStyle,
} from "./types";

/**
 * Arrows sized by a value (the `"arrow"` geometry generator): how a value maps
 * to a length, a color and a direction, and what an arrow looks like. The
 * engines that draw arrows and the legends read this module, so an arrow in a
 * legend is the arrow on the map.
 */

/**
 * How many lengths a layer's arrows come in. Each length and color is its own
 * image, so this bounds the images a layer needs. One step is 3% of the longest
 * arrow, or 1.5 pixels at the default length.
 */
export const VALUE_ARROW_STEPS = 32;

/**
 * The largest scale of an arrow. Whole numbers far past it do not fit in a
 * vector tile, which then draws none of its arrows.
 */
export const VALUE_ARROW_MAX_VALUE = 1e18;

/** How far the `"sides"` arrows lean away from upright, in degrees. */
const SIDES_ANGLE = 60;

/** Bounds on the drawn sizes, so a hand-edited project cannot ask for a huge image. */
export const VALUE_ARROW_MAX_LENGTH = 200;
export const VALUE_ARROW_MAX_WIDTH = 20;

/** A layer's arrow settings, checked and ready to draw. */
export interface ValueArrowSettings {
  property: string;
  /** Set for the `"bearing"` direction only. */
  bearingProperty: string | null;
  direction: GeometryGeneratorArrowDirection;
  /** Added to every bearing: 180 when it names where the flow comes from. */
  bearingOffset: number;
  maxValue: number;
  maxLength: number;
  width: number;
  positiveColor: string;
  negativeColor: string;
}

/**
 * The arrow settings of a style, or `null` when it draws no arrows: another
 * generator is active, a field is still to be chosen, or the scale is unusable.
 *
 * @param style - The layer style.
 * @returns The settings, or `null`.
 */
export function valueArrowSettings(style: LayerStyle): ValueArrowSettings | null {
  if (styleValue(style, "geometryGenerator") !== "arrow") return null;
  const property = styleValue(style, "geometryGeneratorArrowProperty");
  const direction = styleValue(style, "geometryGeneratorArrowDirection");
  const bearingProperty =
    direction === "bearing" ? styleValue(style, "geometryGeneratorArrowBearingProperty") : null;
  const maxValue = styleValue(style, "geometryGeneratorArrowMaxValue");
  const maxLength = styleValue(style, "geometryGeneratorArrowMaxLength");
  const width = styleValue(style, "geometryGeneratorArrowWidth");
  if (!property || bearingProperty === "") return null;
  if (!(Number.isFinite(maxValue) && maxValue > 0)) return null;
  if (!(Number.isFinite(maxLength) && maxLength > 0)) return null;
  const color = (
    key: "geometryGeneratorArrowPositiveColor" | "geometryGeneratorArrowNegativeColor",
  ) => normalizeHexColor(String(styleValue(style, key))) ?? DEFAULT_LAYER_STYLE[key];
  return {
    property,
    bearingProperty,
    direction,
    bearingOffset: styleValue(style, "geometryGeneratorArrowBearingFrom") ? 180 : 0,
    maxValue: Math.min(VALUE_ARROW_MAX_VALUE, maxValue),
    maxLength: Math.min(VALUE_ARROW_MAX_LENGTH, Math.max(1, maxLength)),
    width: Number.isFinite(width) ? Math.min(VALUE_ARROW_MAX_WIDTH, Math.max(1, width)) : 1,
    positiveColor: color("geometryGeneratorArrowPositiveColor"),
    negativeColor: color("geometryGeneratorArrowNegativeColor"),
  };
}

/** Which of the {@link VALUE_ARROW_STEPS} lengths `value` gets; 0 draws nothing. */
export function valueArrowStep(settings: ValueArrowSettings, value: number): number {
  return Math.round(Math.min(1, Math.abs(value) / settings.maxValue) * VALUE_ARROW_STEPS);
}

/**
 * Where the arrow for `value` points, in degrees clockwise from up, or from
 * north when there is a bearing, which is then added to this. A negative value
 * turns an arrow with a bearing around.
 */
export function valueArrowRotation(settings: ValueArrowSettings, value: number): number {
  switch (settings.direction) {
    case "bearing":
      return settings.bearingOffset + (value < 0 ? 180 : 0);
    case "vertical":
      return value < 0 ? 180 : 0;
    default:
      return value < 0 ? -SIDES_ANGLE : SIDES_ANGLE;
  }
}

/** Width of the light edge around an arrow, which keeps it legible on any map or legend. */
export const VALUE_ARROW_EDGE = 1;
export const VALUE_ARROW_EDGE_COLOR = "rgba(255,255,255,0.9)";

/**
 * Longest arrow drawn by ArcGIS picture markers, so `2 * (length + edge)` stays
 * within the ArcGIS SDK's 200 px symbol size limit while keeping steps proportional.
 */
export const ARCGIS_VALUE_ARROW_MAX_LENGTH = 100 - VALUE_ARROW_EDGE;

/**
 * The outline of an arrow that starts at the origin and points up (so its tip
 * is at `[0, -length]`), as a closed ring of `[x, y]` pixels. Shaft and head
 * keep their size at every length, until the arrow gets too short for them. It
 * then keeps some of its shaft, since a bare triangle does not say which of its
 * corners is the tip.
 *
 * @param length - Tail to tip, in pixels.
 * @param width - Shaft width in pixels.
 * @returns The corners, in drawing order.
 */
export function valueArrowOutline(length: number, width: number): [number, number][] {
  const head = Math.min(4 + width * 2, length * 0.6);
  const halfHead = head / 2;
  const halfShaft = Math.min(width, halfHead) / 2;
  const neck = head - length;
  return [
    [-halfShaft, 0],
    [-halfShaft, neck],
    [-halfHead, neck],
    [0, -length],
    [halfHead, neck],
    [halfShaft, neck],
    [halfShaft, 0],
  ];
}

/**
 * One arrow with its light edge as an SVG image, for legends and for maps that take an image URL.
 *
 * @param length - Tail to tip, in pixels.
 * @param width - Shaft width in pixels.
 * @param color - Fill color.
 * @param rotation - Degrees clockwise from up.
 * @param onMap - Whether to put the tail in the middle of the image, for a map
 *   that places and turns an image by its middle. Otherwise the arrow fills it.
 * @returns The SVG markup of a square image: `length` pixels, or twice that on a
 *   map, and the edge on each side.
 */
export function valueArrowSvg(
  length: number,
  width: number,
  color: string,
  rotation: number,
  onMap = false,
): string {
  const side = (onMap ? 2 : 1) * length + 2 * VALUE_ARROW_EDGE;
  const points = valueArrowOutline(length, width)
    .map(([x, y]) => `${x},${onMap ? y : y + length / 2}`)
    .join(" ");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}" ` +
    `viewBox="${-side / 2} ${-side / 2} ${side} ${side}">` +
    `<polygon transform="rotate(${rotation})" points="${points}" fill="${color}" ` +
    `stroke="${VALUE_ARROW_EDGE_COLOR}" stroke-width="${2 * VALUE_ARROW_EDGE}" ` +
    `stroke-linejoin="round" paint-order="stroke"/></svg>`
  );
}
