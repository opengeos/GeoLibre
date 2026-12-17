// How a Zarr layer's `source.selector` names a slice of a non-spatial
// dimension. Renderers disagree about a bare number (a coordinate value, an
// index, or one falling back to the other), so GeoLibre writes the explicit
// form wherever it knows which it means (opengeos/GeoLibre#4108).

/** A dimension's slice, with `type` saying how `selected` is read. */
export interface ZarrSelectorSpec {
  selected: number | string;
  /** `"index"` is an array position, `"value"` (the default) a coordinate value. */
  type?: "index" | "value";
}

/** One dimension's entry: the explicit form, a coordinate label, or a bare number. */
export type ZarrSelectorValue = number | string | ZarrSelectorSpec;

/** A Zarr layer's selector, keyed by non-spatial dimension name. */
export type ZarrLayerSelector = Record<string, ZarrSelectorValue>;

/**
 * Name slices by array position, which every renderer reads the same way.
 *
 * @param indices - Array positions keyed by dimension name.
 * @returns The selector with each position in explicit index form.
 */
export function zarrIndexSelector(
  indices: Readonly<Record<string, number>>,
): Record<string, { selected: number; type: "index" }> {
  return Object.fromEntries(
    Object.entries(indices).map(([dimension, selected]) => [
      dimension,
      { selected, type: "index" as const },
    ]),
  );
}

/**
 * The array position a selector entry names. A bare number counts as one, as
 * the Time Slider wrote it before the explicit form existed.
 *
 * @param value - A `source.selector` entry.
 * @returns The non-negative integer position, or null when the entry names a
 *   coordinate value or is malformed.
 */
export function zarrSelectorIndex(value: unknown): number | null {
  let index = value;
  if (value && typeof value === "object") {
    const spec = value as Partial<ZarrSelectorSpec>;
    if (spec.type !== "index") return null;
    index = spec.selected;
  }
  return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : null;
}
