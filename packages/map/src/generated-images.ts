import type * as maplibregl from "maplibre-gl";

/**
 * Lazily-generated MapLibre sprite images (fill-pattern tiles and marker icons).
 *
 * GeoLibre has no static sprite sheet, so recolorable pattern/marker images are
 * drawn on a canvas on demand. A layer references an image by a deterministic id
 * (which encodes everything needed to regenerate it: shape/pattern + color +
 * size). The missing-image resolver looks up the registered factory, generates
 * the image, and calls `map.addImage` before MapLibre collects the images for a
 * tile. Older GL engines use `styleimagemissing` instead. Both hooks live on the
 * map (not the style), surviving basemap `setStyle` swaps that clear all images:
 * the next render re-requests the id and the image is regenerated.
 */

/**
 * A stable 64-bit (cyrb53-style) hash of arbitrary text, returned as a 16-char
 * hex string. Used to derive a deterministic image id from custom SVG markup;
 * the wider hash keeps the collision probability negligible even for many
 * distinct SVGs (a 32-bit hash would collide after ~65k strings, silently
 * reusing the first SVG's pixels for a colliding one).
 */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

// The custom-SVG source resolver lives in @geolibre/core so the map's sprite
// baker and the two legend renderers cannot disagree about what a marker's
// `markerSvg` means; re-exported here for the existing call sites.
export { resolveSvgSource } from "@geolibre/core";

/** A bitmap accepted by `map.addImage`. */
export type GeneratedImage = Parameters<maplibregl.Map["addImage"]>[1];

/** The result of generating an image: the bitmap plus its sprite pixel ratio. */
export interface GeneratedImageResult {
  image: GeneratedImage;
  pixelRatio: number;
}

/** Produces an image synchronously, or asynchronously (e.g. rasterizing SVG). */
/**
 * Materialise a generated image as a canvas, for renderers that take an
 * element rather than MapLibre's `addImage` payload (the globe's billboards
 * and polygon materials). Resolves `null` when the factory produced nothing
 * or the payload is a shape a canvas cannot be drawn from.
 */
export async function generatedImageToCanvas(
  produced: ReturnType<GeneratedImageFactory>,
): Promise<{ canvas: HTMLCanvasElement; pixelRatio: number } | null> {
  const result = await produced;
  if (!result) return null;
  const { image, pixelRatio } = result;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return null;
  if (typeof ImageData !== "undefined" && image instanceof ImageData) {
    canvas.width = image.width;
    canvas.height = image.height;
    context.putImageData(image, 0, 0);
    return { canvas, pixelRatio };
  }
  const drawable = image as { width?: number; height?: number; data?: unknown };
  if (drawable.data instanceof Uint8ClampedArray || drawable.data instanceof Uint8Array) {
    const width = drawable.width ?? 0;
    const height = drawable.height ?? 0;
    if (!width || !height) return null;
    canvas.width = width;
    canvas.height = height;
    const pixels = new Uint8ClampedArray(drawable.data.length);
    pixels.set(drawable.data as Uint8ClampedArray);
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    return { canvas, pixelRatio };
  }
  if (typeof drawable.width === "number" && typeof drawable.height === "number") {
    canvas.width = drawable.width;
    canvas.height = drawable.height;
    try {
      context.drawImage(image as CanvasImageSource, 0, 0);
      return { canvas, pixelRatio };
    } catch {
      return null;
    }
  }
  return null;
}

export type GeneratedImageFactory = () =>
  | GeneratedImageResult
  | Promise<GeneratedImageResult | null>
  | null;

// Keyed by the deterministic image id. Ids are unique per (pattern|shape, color,
// size), so a global registry is safe and shared across maps.
const factories = new Map<string, GeneratedImageFactory>();
const wiredMaps = new WeakSet<maplibregl.Map>();
const activeMaps = new Set<WeakRef<maplibregl.Map>>();

// Factories for whole families of ids that share a prefix; see
// `registerGeneratedImageFamily`.
const families = new Map<string, (id: string) => GeneratedImageResult | null>();

// Bound the registry so a long session of custom-SVG editing (each distinct
// markup hashes to a new id) can't grow it without limit. Built-in shapes and
// patterns have low cardinality and stay well under this.
const MAX_GENERATED_IMAGE_FACTORIES = 512;

/**
 * The registered factory for a generated image id, for renderers that bake
 * their own sprite sheet (the ArcGIS vector tile layer) instead of answering
 * MapLibre's `styleimagemissing`.
 *
 * @param id - A generated image id.
 * @returns The factory, or `undefined` when the id is not a generated image.
 */
export function generatedImageFactory(id: string): GeneratedImageFactory | undefined {
  const factory = factories.get(id);
  if (factory) return factory;
  for (const [prefix, draw] of families) {
    if (id.startsWith(prefix)) return () => draw(id);
  }
  return undefined;
}

/**
 * Register one factory for every id that starts with `prefix`, for symbology
 * that builds its image ids per feature, in an expression. Listing each id with
 * {@link registerGeneratedImage} would let a few such layers fill the registry
 * and push other layers' images out of it.
 *
 * @param prefix - What the family's ids start with.
 * @param draw - Draws the image an id describes.
 */
export function registerGeneratedImageFamily(
  prefix: string,
  draw: (id: string) => GeneratedImageResult | null,
): void {
  families.set(prefix, draw);
}

/**
 * Register the factory that generates the image for `id`. Idempotent: re-running
 * with the same id keeps the existing factory (the id fully determines the
 * pixels, so any factory for it is equivalent). Evicts the oldest entry when the
 * cap is reached — safe because layer sync re-registers any id still in use, and
 * `styleimagemissing` re-fires if MapLibre later needs an evicted image.
 */
export function registerGeneratedImage(id: string, factory: GeneratedImageFactory): void {
  const isPlaceholder = !factories.has(id);
  if (factories.has(id)) return;
  if (factories.size >= MAX_GENERATED_IMAGE_FACTORIES) {
    const oldest = factories.keys().next().value;
    if (oldest !== undefined) factories.delete(oldest);
  }
  factories.set(id, factory);

  if (isPlaceholder) {
    for (const ref of [...activeMaps]) {
      const map = ref.deref();
      if (!map || !wiredMaps.has(map)) {
        activeMaps.delete(ref);
        continue;
      }
      // mapbox-gl's image manager has no image scope until its style has
      // loaded, so `hasImage` throws there instead of answering false. A map
      // that is not ready holds no stale placeholder to replace, and asks for
      // the image through `styleimagemissing` once it is.
      let stale = false;
      try {
        stale = map.hasImage(id);
      } catch {
        continue;
      }
      if (stale) {
        try {
          map.removeImage(id);
        } catch {
          // Ignore
        }
        void addGeneratedImage(map, id);
      }
    }
  }
}

const TRANSPARENT_1X1 = new Uint8Array([0, 0, 0, 0]);

function addGeneratedImage(map: maplibregl.Map, id: string): void | Promise<void> {
  if (map.hasImage(id)) return;
  const factory = generatedImageFactory(id);
  if (!factory) {
    map.addImage(id, { width: 1, height: 1, data: TRANSPARENT_1X1 });
    return;
  }
  let result: ReturnType<GeneratedImageFactory>;
  try {
    result = factory();
  } catch {
    map.addImage(id, { width: 1, height: 1, data: TRANSPARENT_1X1 });
    return;
  }
  if (!result) {
    map.addImage(id, { width: 1, height: 1, data: TRANSPARENT_1X1 });
    return;
  }
  if (result instanceof Promise) {
    return result
      .then((resolved) => {
        if (!wiredMaps.has(map)) return;
        if (resolved && !map.hasImage(id)) {
          map.addImage(id, resolved.image, { pixelRatio: resolved.pixelRatio });
        } else if (!map.hasImage(id)) {
          map.addImage(id, { width: 1, height: 1, data: TRANSPARENT_1X1 });
        }
      })
      .catch(() => {
        if (wiredMaps.has(map) && !map.hasImage(id)) {
          map.addImage(id, { width: 1, height: 1, data: TRANSPARENT_1X1 });
        }
      });
  }
  map.addImage(id, result.image, { pixelRatio: result.pixelRatio });
}

/**
 * Install the one-time missing-image hook that materializes generated
 * images for this map. Safe to call on every sync; it wires the map only once.
 */
export function ensureGeneratedImageHandler(map: maplibregl.Map): void {
  if (wiredMaps.has(map)) return;
  // Guard against stub maps (unit tests) that do not implement the event API.
  if (typeof map.on !== "function") return;
  wiredMaps.add(map);
  const ref = new WeakRef(map);
  activeMaps.add(ref);
  // An image can finish loading after its map was removed. Dropping the map
  // from both sets keeps late promises and placeholder replacements from
  // calling into a removed map (on mapbox-gl, `addImage` would allocate a new
  // style that nothing ever releases).
  map.on("remove", () => {
    wiredMaps.delete(map);
    activeMaps.delete(ref);
  });
  if (typeof map.setMissingStyleImageResolver === "function") {
    // MapLibre 6 fires styleimagemissing after collecting a tile's images.
    // Resolve beforehand, awaiting SVG rasterization as well as built-in tiles.
    // The map holds a single resolver, so hand ids that are not generated
    // images to whichever one was installed before ours (MapLibre exposes no
    // getter; the field is read defensively).
    const previous = (map as { _missingStyleImageResolver?: unknown })._missingStyleImageResolver;
    const fallback =
      typeof previous === "function"
        ? (previous as (id: string) => void | Promise<void>)
        : undefined;
    map.setMissingStyleImageResolver((id) =>
      generatedImageFactory(id) ? addGeneratedImage(map, id) : fallback?.(id),
    );
  } else {
    // Mapbox GL and older MapLibre versions still request images by event.
    map.on("styleimagemissing", (event) => {
      void addGeneratedImage(map, event.id);
    });
  }
}
