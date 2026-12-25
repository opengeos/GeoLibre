import {
  VALUE_ARROW_EDGE,
  VALUE_ARROW_EDGE_COLOR,
  VALUE_ARROW_MAX_LENGTH,
  VALUE_ARROW_MAX_WIDTH,
  VALUE_ARROW_STEPS,
  valueArrowOutline,
  valueArrowRotation,
  valueArrowSettings,
  type GeoLibreLayer,
  type ValueArrowSettings,
} from "@geolibre/core";
import type * as maplibregl from "maplibre-gl";
import { VALUE_ARROW_BEARING_PROPERTY, VALUE_ARROW_VALUE_PROPERTY } from "./derived-geometry";
import { registerGeneratedImageFamily, type GeneratedImageResult } from "./generated-images";

/**
 * Map symbols for the `"arrow"` geometry generator. Arrows are images at a
 * fixed size on screen, not shapes on the ground, so that two equal values are
 * equally long at any zoom and latitude of a flat map.
 */

type Expression = maplibregl.ExpressionSpecification;

const IMAGE_PREFIX = "geolibre-value-arrow-";
const PIXEL_RATIO = 2;

/** A map with more arrow images than this loses the ones it no longer draws. */
const MAX_IMAGES = 256;

/** The id of an arrow's image, up to the step that sets its length. */
function imageIdStem({ maxLength, width }: ValueArrowSettings, color: string): string {
  return `${IMAGE_PREFIX}${color.slice(1)}-${maxLength}-${width}-`;
}

function drawValueArrow(id: string): GeneratedImageResult | null {
  const parts = id.slice(IMAGE_PREFIX.length).split("-");
  if (parts.length !== 4) return null;
  const [color, rawMaxLength, rawWidth, rawStep] = parts;
  if (!/^[0-9a-f]{6}$/i.test(color)) return null;
  const maxLength = Number(rawMaxLength);
  const width = Number(rawWidth);
  const step = Number(rawStep);
  // A basemap's own style can ask for any id, so every bound is checked here too.
  if (!(maxLength >= 1 && maxLength <= VALUE_ARROW_MAX_LENGTH)) return null;
  if (!(width >= 1 && width <= VALUE_ARROW_MAX_WIDTH)) return null;
  if (!(Number.isInteger(step) && step >= 1 && step <= VALUE_ARROW_STEPS)) return null;
  const length = (maxLength * step) / VALUE_ARROW_STEPS;
  const outline = valueArrowOutline(length, width);
  const halfWidth = Math.max(...outline.map(([x]) => x)) + VALUE_ARROW_EDGE;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(halfWidth * 2 * PIXEL_RATIO);
  canvas.height = Math.ceil((length + VALUE_ARROW_EDGE * 2) * PIXEL_RATIO);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // The tail sits on the bottom edge, above the light edge around it.
  ctx.setTransform(
    PIXEL_RATIO,
    0,
    0,
    PIXEL_RATIO,
    canvas.width / 2,
    canvas.height - VALUE_ARROW_EDGE * PIXEL_RATIO,
  );
  ctx.beginPath();
  for (const [x, y] of outline) ctx.lineTo(x, y);
  ctx.closePath();
  ctx.lineJoin = "round";
  ctx.lineWidth = VALUE_ARROW_EDGE * 2;
  ctx.strokeStyle = VALUE_ARROW_EDGE_COLOR;
  ctx.stroke();
  ctx.fillStyle = `#${color}`;
  ctx.fill();
  return {
    image: ctx.getImageData(0, 0, canvas.width, canvas.height),
    pixelRatio: PIXEL_RATIO,
  };
}

registerGeneratedImageFamily(IMAGE_PREFIX, drawValueArrow);

/**
 * The filter and layout of the symbol layer that draws a layer's arrows from
 * {@link buildValueArrowPoints}' points.
 *
 * @param settings - The layer's arrow settings.
 * @returns The symbol layer's filter and layout.
 */
export function valueArrowSymbol(settings: ValueArrowSettings): {
  filter: maplibregl.FilterSpecification;
  layout: NonNullable<maplibregl.SymbolLayerSpecification["layout"]>;
} {
  const value: Expression = ["get", VALUE_ARROW_VALUE_PROPERTY];
  const bySign = (negative: string | number, positive: string | number): Expression => [
    "case",
    ["<", value, 0],
    negative,
    positive,
  ];
  const step: Expression = [
    "round",
    ["*", ["min", 1, ["/", ["abs", value], settings.maxValue]], VALUE_ARROW_STEPS],
  ];
  return {
    filter: [">", step, 0],
    layout: {
      "icon-image": [
        "concat",
        bySign(
          imageIdStem(settings, settings.negativeColor),
          imageIdStem(settings, settings.positiveColor),
        ),
        step,
      ],
      "icon-anchor": "bottom",
      "icon-offset": [0, VALUE_ARROW_EDGE],
      "icon-rotate": [
        "+",
        ["get", VALUE_ARROW_BEARING_PROPERTY],
        bySign(valueArrowRotation(settings, -1), valueArrowRotation(settings, 1)),
      ],
      // A bearing is a direction on the ground; the others are directions on
      // the screen, which must hold when the map turns.
      "icon-rotation-alignment": settings.direction === "bearing" ? "map" : "viewport",
      // Every arrow is data, so none may give way to another.
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      // Short arrows on top, where a long one would hide them.
      "symbol-sort-key": ["-", step],
    },
  };
}

/**
 * Take the arrow images that no layer draws any more off a map. A map keeps
 * every image it is given, and each color passed over while picking one brings
 * up to 32 more.
 *
 * @param map - The map whose layers were just synced.
 * @param layers - Those layers.
 */
export function removeUnusedValueArrowImages(
  map: Pick<maplibregl.Map, "hasImage" | "listImages" | "removeImage">,
  layers: readonly GeoLibreLayer[],
): void {
  // Stub maps in unit tests hold no images.
  if (typeof map.listImages !== "function") return;
  const images = map.listImages().filter((id) => id.startsWith(IMAGE_PREFIX));
  if (images.length <= MAX_IMAGES) return;
  const used = layers.flatMap((layer) => {
    const settings = valueArrowSettings(layer.style);
    return settings
      ? [
          imageIdStem(settings, settings.positiveColor),
          imageIdStem(settings, settings.negativeColor),
        ]
      : [];
  });
  for (const id of images) {
    // Each removal tells the map's listeners, and one of those can sync the
    // layers again, which removes the rest.
    if (!used.some((stem) => id.startsWith(stem)) && map.hasImage(id)) map.removeImage(id);
  }
}
