/**
 * Zero-copy GeoArrow-to-deck.gl binary layer adapter.
 *
 * Translates a contiguous {@link GeoArrowBatch} (`Float64Array` coordinates,
 * `Int32Array` ring/part offsets, and columnar typed attributes) directly into
 * deck.gl binary attribute payloads (`ScatterplotLayer`, `PathLayer`, and
 * binary `GeoJsonLayer` with pre-triangulated polygons) without materializing
 * intermediate GeoJSON feature objects or re-tiling on filter/style updates.
 */

import {
  getGeoArrowColumnValue,
  isColumnValueValid,
  styleValue,
  type GeoArrowBatch,
  type GeoArrowColumn,
  type GeoLibreLayer,
  type LayerStyle,
} from "@geolibre/core";

/** Four-channel `[r, g, b, a]` color tuple in 0..255 range. */
export type RgbaTuple = readonly [number, number, number, number];

/** Brush predicate evaluated directly against columnar {@link GeoArrowBatch} buffers. */
export type GeoArrowBrushPredicate =
  | {
      readonly kind: "range";
      readonly field: string;
      readonly min: number;
      readonly max: number;
      /** Whether `max` is inclusive (default `true`; set `false` for interior `[a, b)` bins). */
      readonly inclusiveMax?: boolean;
    }
  | {
      readonly kind: "category";
      readonly field: string;
      readonly values: readonly string[];
    }
  | {
      readonly kind: "bbox";
      readonly bounds: readonly [west: number, south: number, east: number, north: number];
    };

/** Typed deck.gl binary attribute descriptor (`{ value, size }`). */
export interface DeckBinaryAttribute<
  T extends Float64Array | Float32Array | Uint8Array | Uint32Array,
> {
  readonly value: T;
  readonly size: number;
  readonly normalized?: boolean;
}

/** Binary payload compatible with deck.gl `ScatterplotLayer` (`data` prop). */
export interface GeoArrowBinaryPoints {
  readonly kind: "points";
  /** Number of rendered vertices/points. */
  readonly length: number;
  /** Feature index for each rendered point (1:1 for Point, expanded for MultiPoint). */
  readonly featureIndices: Uint32Array;
  readonly attributes: {
    readonly getPosition: DeckBinaryAttribute<Float64Array>;
    readonly getFillColor: DeckBinaryAttribute<Uint8Array>;
    readonly getLineColor: DeckBinaryAttribute<Uint8Array>;
    readonly getRadius: DeckBinaryAttribute<Float32Array>;
    readonly getFilterValue?: DeckBinaryAttribute<Uint8Array>;
  };
}

/** Binary payload compatible with deck.gl `PathLayer` (`data` prop). */
export interface GeoArrowBinaryPaths {
  readonly kind: "paths";
  /** Number of rendered path parts. */
  readonly length: number;
  /** Starting vertex index for each path part (`length + 1` entries). */
  readonly startIndices: Uint32Array;
  /** Feature index for each rendered vertex. */
  readonly featureIndices: Uint32Array;
  readonly attributes: {
    readonly getPath: DeckBinaryAttribute<Float64Array>;
    readonly getColor: DeckBinaryAttribute<Uint8Array>;
    readonly getWidth: DeckBinaryAttribute<Float32Array>;
    readonly getFilterValue?: DeckBinaryAttribute<Uint8Array>;
  };
}

/** Empty points geometry section required by deck.gl `BinaryFeatureCollection`. */
export interface DeckBinaryPointsSection {
  readonly type: "Point";
  readonly positions: DeckBinaryAttribute<Float64Array>;
  readonly globalFeatureIds: DeckBinaryAttribute<Uint32Array>;
  readonly featureIds: DeckBinaryAttribute<Uint32Array>;
  readonly properties: readonly Record<string, unknown>[];
  readonly numericProps: Readonly<Record<string, DeckBinaryAttribute<Float64Array>>>;
}

/** Empty lines geometry section required by deck.gl `BinaryFeatureCollection`. */
export interface DeckBinaryLinesSection {
  readonly type: "LineString";
  readonly positions: DeckBinaryAttribute<Float64Array>;
  readonly pathIndices: DeckBinaryAttribute<Uint32Array>;
  readonly globalFeatureIds: DeckBinaryAttribute<Uint32Array>;
  readonly featureIds: DeckBinaryAttribute<Uint32Array>;
  readonly properties: readonly Record<string, unknown>[];
  readonly numericProps: Readonly<Record<string, DeckBinaryAttribute<Float64Array>>>;
}

/** Binary polygon section consumed by deck.gl `GeoJsonLayer` (`createLayerPropsFromBinary`). */
export interface DeckBinaryPolygonsSection {
  readonly type: "Polygon";
  readonly positions: DeckBinaryAttribute<Float64Array>;
  readonly polygonIndices: DeckBinaryAttribute<Uint32Array>;
  readonly primitivePolygonIndices: DeckBinaryAttribute<Uint32Array>;
  readonly triangles: DeckBinaryAttribute<Uint32Array>;
  readonly globalFeatureIds: DeckBinaryAttribute<Uint32Array>;
  readonly featureIds: DeckBinaryAttribute<Uint32Array>;
  readonly properties: readonly Record<string, unknown>[];
  readonly numericProps: Readonly<Record<string, DeckBinaryAttribute<Float64Array>>>;
  readonly attributes: {
    readonly getFillColor: DeckBinaryAttribute<Uint8Array>;
    readonly getLineColor: DeckBinaryAttribute<Uint8Array>;
    /** Used by `GeoJsonLayer`'s `polygons-stroke` `PathLayer` sublayer. */
    readonly getColor: DeckBinaryAttribute<Uint8Array>;
    /** Used by `GeoJsonLayer`'s `polygons-stroke` `PathLayer` sublayer. */
    readonly getWidth: DeckBinaryAttribute<Float32Array>;
    readonly getLineWidth: DeckBinaryAttribute<Float32Array>;
    readonly getFilterValue?: DeckBinaryAttribute<Uint8Array>;
  };
}

/**
 * Binary payload compatible with deck.gl `GeoJsonLayer` (`BinaryFeatureCollection`
 * contract): pre-triangulated `triangles` handle outer rings and interior holes
 * cleanly in `SolidPolygonLayer` while `primitivePolygonIndices` drives the
 * stroked outline `PathLayer` sublayer without copying `batch.coordinates`.
 */
export interface GeoArrowBinaryPolygons {
  readonly kind: "polygons";
  readonly shape: "binary-feature-collection";
  /** Number of rendered polygon primitives (expanded for MultiPolygon). */
  readonly length: number;
  /** Starting vertex index for each polygon (`length + 1` entries). */
  readonly startIndices: Uint32Array;
  /** Starting vertex index for each ring (outer + interior rings) across all polygons. */
  readonly ringIndices: Uint32Array;
  /** Feature index for each vertex. */
  readonly featureIndices: Uint32Array;
  /** Pre-triangulated vertex index buffer referencing `polygons.positions.value`. */
  readonly triangles: Uint32Array;
  readonly points: DeckBinaryPointsSection;
  readonly lines: DeckBinaryLinesSection;
  readonly polygons: DeckBinaryPolygonsSection;
}

export type GeoArrowBinaryData =
  | GeoArrowBinaryPoints
  | GeoArrowBinaryPaths
  | GeoArrowBinaryPolygons;

/** Options for converting a {@link GeoArrowBatch} into deck.gl binary buffers. */
export interface GeoArrowDeckOptions {
  /** Optional layer style controlling fill/stroke colors, opacity, radius, and width. */
  style?: Partial<LayerStyle>;
  /** Layer visibility flag (default `true`). */
  visible?: boolean;
  /** Layer-level opacity multiplier in `[0, 1]` (default `1`). */
  opacity?: number;
  /** Optional MapLibre style layer id to render beneath in an interleaved deck overlay. */
  beforeId?: string;
  /**
   * Optional per-feature visibility mask (`0` = filtered out, `1` = visible).
   * When provided, filtered-out vertices receive alpha `0` AND `getFilterValue`
   * carries the raw mask for deck.gl `DataFilterExtension`.
   */
  filterMask?: Uint8Array;
  /** Optional numeric field mapped to graduated fill/line color stops. */
  graduated?: {
    readonly field: string;
    readonly stops: ReadonlyArray<{ readonly value: number; readonly color: string }>;
  };
  /** Optional categorical field mapped to discrete colors. */
  categorized?: {
    readonly field: string;
    readonly colors: Readonly<Record<string, string>>;
    readonly fallbackColor?: string;
  };
}

/** Deck.gl layer descriptor ready to instantiate with `@deck.gl/layers`. */
export interface GeoArrowDeckLayerDescriptor {
  readonly layerType: "ScatterplotLayer" | "PathLayer" | "GeoJsonLayer";
  readonly id: string;
  readonly data: GeoArrowBinaryData;
  readonly visible: boolean;
  readonly pickable: boolean;
  readonly stroked: boolean;
  readonly filled: boolean;
  readonly extruded: boolean;
  readonly opacity: number;
  readonly positionFormat: "XY" | "XYZ";
  readonly beforeId?: string;
  readonly radiusUnits?: "pixels";
  readonly widthUnits?: "pixels" | "meters";
  readonly lineWidthUnits?: "pixels" | "meters";
  readonly _pathType?: "open";
}

/**
 * Host bridge mounted on a map renderer's shared interleaved deck.gl overlay
 * (e.g. `@geolibre/plugins/shared-deck-overlay`) so `MapController` can sync
 * binary GeoArrow layers without `@geolibre/map` depending directly on deck.gl.
 */
export interface GeoArrowDeckOverlayHost {
  syncGeoArrowLayers(descriptors: readonly GeoArrowDeckLayerDescriptor[]): void;
}

const DEFAULT_FILL: RgbaTuple = [59, 130, 246, 204];

/** Parse a `#rgb`, `#rrggbb`, `#rrggbbaa`, or `rgb()/rgba()` CSS color into RGBA bytes. */
export function parseCssColorRgba(color: unknown, opacityOverride?: number): RgbaTuple {
  let r = DEFAULT_FILL[0];
  let g = DEFAULT_FILL[1];
  let b = DEFAULT_FILL[2];
  let a = 255;

  if (typeof color === "string") {
    const trimmed = color.trim();
    if (trimmed.startsWith("#")) {
      const hex = trimmed.slice(1);
      if (hex.length === 3 && /^[0-9a-fA-F]{3}$/.test(hex)) {
        r = parseInt(hex[0] + hex[0], 16);
        g = parseInt(hex[1] + hex[1], 16);
        b = parseInt(hex[2] + hex[2], 16);
      } else if (hex.length === 6 && /^[0-9a-fA-F]{6}$/.test(hex)) {
        r = parseInt(hex.slice(0, 2), 16);
        g = parseInt(hex.slice(2, 4), 16);
        b = parseInt(hex.slice(4, 6), 16);
      } else if (hex.length === 8 && /^[0-9a-fA-F]{8}$/.test(hex)) {
        r = parseInt(hex.slice(0, 2), 16);
        g = parseInt(hex.slice(2, 4), 16);
        b = parseInt(hex.slice(4, 6), 16);
        a = parseInt(hex.slice(6, 8), 16);
      }
    } else {
      const match = trimmed.match(
        /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
      );
      if (match) {
        r = clampByte(Number(match[1]));
        g = clampByte(Number(match[2]));
        b = clampByte(Number(match[3]));
        if (match[4] !== undefined) {
          a = clampByte(Number(match[4]) * 255);
        }
      }
    }
  }

  if (typeof opacityOverride === "number" && Number.isFinite(opacityOverride)) {
    const clamped = Math.max(0, Math.min(1, opacityOverride));
    a = Math.round((a / 255) * clamped * 255);
  }
  return [r, g, b, a];
}

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function findColumn(batch: GeoArrowBatch, field: string): GeoArrowColumn | null {
  if (!batch.columns) return null;
  const idx = batch.columns.names.indexOf(field);
  return idx >= 0 ? batch.columns.columns[idx] : null;
}

function toStrictFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function readNumericFeatureValue(
  batch: GeoArrowBatch,
  field: string,
  featureIdx: number,
): number | null {
  const col = findColumn(batch, field);
  if (col) {
    if (col.kind === "int32" || col.kind === "float64") {
      if (!isColumnValueValid(col.nulls, featureIdx)) return null;
      const v = col.values[featureIdx];
      return Number.isFinite(v) ? v : null;
    }
    return toStrictFiniteNumber(getGeoArrowColumnValue(col, featureIdx));
  }
  return toStrictFiniteNumber(batch.properties?.[featureIdx]?.[field]);
}

function readStringFeatureValue(
  batch: GeoArrowBatch,
  field: string,
  featureIdx: number,
): string | null {
  const col = findColumn(batch, field);
  if (col) {
    const raw = getGeoArrowColumnValue(col, featureIdx);
    return raw === null || raw === undefined ? null : String(raw);
  }
  const raw = batch.properties?.[featureIdx]?.[field];
  return raw === null || raw === undefined ? null : String(raw);
}

function featureVertexRange(batch: GeoArrowBatch, featureIdx: number): readonly [number, number] {
  switch (batch.geometryType) {
    case "Point":
      return [featureIdx, featureIdx + 1];
    case "MultiPoint":
    case "LineString": {
      const start = batch.geomOffsets ? batch.geomOffsets[featureIdx] : 0;
      const end = batch.geomOffsets ? batch.geomOffsets[featureIdx + 1] : 0;
      return [start, end];
    }
    case "MultiLineString":
    case "Polygon": {
      const ringStart = batch.geomOffsets ? batch.geomOffsets[featureIdx] : 0;
      const ringEnd = batch.geomOffsets ? batch.geomOffsets[featureIdx + 1] : 0;
      const vStart = batch.ringOffsets ? batch.ringOffsets[ringStart] : 0;
      const vEnd = batch.ringOffsets ? batch.ringOffsets[ringEnd] : 0;
      return [vStart, vEnd];
    }
    case "MultiPolygon": {
      const polyStart = batch.polygonOffsets ? batch.polygonOffsets[featureIdx] : 0;
      const polyEnd = batch.polygonOffsets ? batch.polygonOffsets[featureIdx + 1] : 0;
      const ringStart = batch.geomOffsets ? batch.geomOffsets[polyStart] : 0;
      const ringEnd = batch.geomOffsets ? batch.geomOffsets[polyEnd] : 0;
      const vStart = batch.ringOffsets ? batch.ringOffsets[ringStart] : 0;
      const vEnd = batch.ringOffsets ? batch.ringOffsets[ringEnd] : 0;
      return [vStart, vEnd];
    }
  }
}

function normalizeLon(lon: number): number {
  let wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (wrapped === -180 && lon > 0) wrapped = 180;
  return wrapped;
}

function bboxOverlapsExtent(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  west: number,
  south: number,
  east: number,
  north: number,
): boolean {
  if (maxY < south || minY > north) return false;
  if (east - west >= 360) return true;

  const w = normalizeLon(west);
  const e = normalizeLon(east);
  const overlapsLon = (lo: number, hi: number): boolean => {
    if (w > e) {
      // Viewport wraps across the antimeridian: [w, 180] U [-180, e]
      return hi >= w || lo <= e;
    }
    return hi >= w && lo <= e;
  };
  if (overlapsLon(minX, maxX)) return true;
  if (minX === 180 && maxX === 180 && overlapsLon(-180, -180)) return true;
  if (minX === -180 && maxX === -180 && overlapsLon(180, 180)) return true;
  return false;
}

/**
 * Evaluate one or more linked-brush predicates directly over a {@link GeoArrowBatch}'s
 * typed columnar buffers and coordinate array. Returns a `Uint8Array` of length
 * `batch.featureCount` where `1` means the feature passes all predicates and `0`
 * means filtered out.
 */
export function evaluateGeoArrowBrushMask(
  batch: GeoArrowBatch,
  predicates: readonly GeoArrowBrushPredicate[],
): Uint8Array {
  const count = batch.featureCount;
  const mask = new Uint8Array(count);
  mask.fill(1);
  if (count === 0 || predicates.length === 0) return mask;

  const dim = batch.coordDimensions;
  const coords = batch.coordinates;

  for (const predicate of predicates) {
    if (predicate.kind === "range") {
      const { field, min, max, inclusiveMax = true } = predicate;
      const col = findColumn(batch, field);
      if (col && (col.kind === "int32" || col.kind === "float64")) {
        const vals = col.values;
        const nulls = col.nulls;
        for (let i = 0; i < count; i++) {
          if (mask[i] === 0) continue;
          if (!isColumnValueValid(nulls, i)) {
            mask[i] = 0;
            continue;
          }
          const v = vals[i];
          if (!Number.isFinite(v) || v < min || (inclusiveMax ? v > max : v >= max)) {
            mask[i] = 0;
          }
        }
      } else {
        for (let i = 0; i < count; i++) {
          if (mask[i] === 0) continue;
          const v = readNumericFeatureValue(batch, field, i);
          if (v === null || v < min || (inclusiveMax ? v > max : v >= max)) {
            mask[i] = 0;
          }
        }
      }
    } else if (predicate.kind === "category") {
      if (predicate.values.length === 0) continue;
      const allowed = new Set(predicate.values);
      const col = findColumn(batch, predicate.field);
      if (col && col.kind === "dict-string") {
        const allowedCodes = new Uint8Array(col.dictionary.length);
        for (let d = 0; d < col.dictionary.length; d++) {
          if (allowed.has(col.dictionary[d])) allowedCodes[d] = 1;
        }
        const codes = col.codes;
        const nulls = col.nulls;
        for (let i = 0; i < count; i++) {
          if (mask[i] === 0) continue;
          if (!isColumnValueValid(nulls, i) || allowedCodes[codes[i]] !== 1) {
            mask[i] = 0;
          }
        }
      } else {
        for (let i = 0; i < count; i++) {
          if (mask[i] === 0) continue;
          const v = readStringFeatureValue(batch, predicate.field, i);
          if (v === null || !allowed.has(v)) mask[i] = 0;
        }
      }
    } else if (predicate.kind === "bbox") {
      const [west, south, east, north] = predicate.bounds;
      for (let i = 0; i < count; i++) {
        if (mask[i] === 0) continue;
        const [vStart, vEnd] = featureVertexRange(batch, i);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let v = vStart; v < vEnd; v++) {
          const x = coords[v * dim];
          const y = coords[v * dim + 1];
          if (Number.isFinite(x) && Number.isFinite(y)) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
        if (
          !(minX <= maxX && minY <= maxY) ||
          !bboxOverlapsExtent(minX, minY, maxX, maxY, west, south, east, north)
        ) {
          mask[i] = 0;
        }
      }
    }
  }

  return mask;
}

function resolveFeatureColors(
  batch: GeoArrowBatch,
  baseRgba: RgbaTuple,
  options: GeoArrowDeckOptions,
): Uint8Array {
  const count = batch.featureCount;
  const out = new Uint8Array(count * 4);
  const opacityFactor = baseRgba[3] / 255;

  if (options.graduated && options.graduated.stops.length > 0) {
    const sorted = [...options.graduated.stops]
      .sort((a, b) => a.value - b.value)
      .map((stop) => ({ value: stop.value, rgba: parseCssColorRgba(stop.color, opacityFactor) }));
    const field = options.graduated.field;
    for (let i = 0; i < count; i++) {
      const v = readNumericFeatureValue(batch, field, i);
      let rgba = baseRgba;
      if (v !== null) {
        if (v <= sorted[0].value) {
          rgba = sorted[0].rgba;
        } else if (v >= sorted[sorted.length - 1].value) {
          rgba = sorted[sorted.length - 1].rgba;
        } else {
          for (let s = 0; s < sorted.length - 1; s++) {
            const a = sorted[s];
            const b = sorted[s + 1];
            if (v >= a.value && v <= b.value) {
              const span = b.value - a.value;
              const t = span > 0 ? (v - a.value) / span : 0;
              rgba = [
                Math.round(a.rgba[0] + (b.rgba[0] - a.rgba[0]) * t),
                Math.round(a.rgba[1] + (b.rgba[1] - a.rgba[1]) * t),
                Math.round(a.rgba[2] + (b.rgba[2] - a.rgba[2]) * t),
                Math.round(a.rgba[3] + (b.rgba[3] - a.rgba[3]) * t),
              ];
              break;
            }
          }
        }
      }
      const o = i * 4;
      out[o] = rgba[0];
      out[o + 1] = rgba[1];
      out[o + 2] = rgba[2];
      out[o + 3] = rgba[3];
    }
    return out;
  }

  if (options.categorized) {
    const { field, colors, fallbackColor } = options.categorized;
    const fallback = fallbackColor ? parseCssColorRgba(fallbackColor, opacityFactor) : baseRgba;
    const parsedMap = new Map<string, RgbaTuple>();
    for (const [key, val] of Object.entries(colors)) {
      parsedMap.set(key, parseCssColorRgba(val, opacityFactor));
    }
    for (let i = 0; i < count; i++) {
      const key = readStringFeatureValue(batch, field, i);
      const rgba = (key !== null ? parsedMap.get(key) : undefined) ?? fallback;
      const o = i * 4;
      out[o] = rgba[0];
      out[o + 1] = rgba[1];
      out[o + 2] = rgba[2];
      out[o + 3] = rgba[3];
    }
    return out;
  }

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    out[o] = baseRgba[0];
    out[o + 1] = baseRgba[1];
    out[o + 2] = baseRgba[2];
    out[o + 3] = baseRgba[3];
  }
  return out;
}

function buildVertexFeatureIndices(batch: GeoArrowBatch): Uint32Array {
  const vertexCount = Math.floor(batch.coordinates.length / batch.coordDimensions);
  const out = new Uint32Array(vertexCount);
  if (batch.geometryType === "Point") {
    for (let i = 0; i < vertexCount; i++) out[i] = i;
    return out;
  }
  for (let f = 0; f < batch.featureCount; f++) {
    const [start, end] = featureVertexRange(batch, f);
    for (let v = start; v < end && v < vertexCount; v++) {
      out[v] = f;
    }
  }
  return out;
}

function expandFeatureColorsToVertices(
  featureColors: Uint8Array,
  featureIndices: Uint32Array,
  filterMask?: Uint8Array,
): { colors: Uint8Array; vertexFilter?: Uint8Array } {
  const vertexCount = featureIndices.length;
  const colors = new Uint8Array(vertexCount * 4);
  const vertexFilter = filterMask ? new Uint8Array(vertexCount) : undefined;
  for (let v = 0; v < vertexCount; v++) {
    const f = featureIndices[v];
    const visible = !filterMask || filterMask[f] === 1;
    if (vertexFilter) vertexFilter[v] = visible ? 1 : 0;
    const fo = f * 4;
    const vo = v * 4;
    colors[vo] = featureColors[fo];
    colors[vo + 1] = featureColors[fo + 1];
    colors[vo + 2] = featureColors[fo + 2];
    colors[vo + 3] = visible ? featureColors[fo + 3] : 0;
  }
  return { colors, vertexFilter };
}

/**
 * Build zero-copy deck.gl binary attribute buffers directly from a {@link GeoArrowBatch}.
 *
 * The `batch.coordinates` `Float64Array` is passed straight through by reference
 * (zero coordinate copying) as the GPU vertex position buffer.
 */
export function buildGeoArrowBinaryData(
  batch: GeoArrowBatch,
  options: GeoArrowDeckOptions = {},
): GeoArrowBinaryData {
  const style = options.style ?? {};
  const fillOpacity = typeof style.fillOpacity === "number" ? style.fillOpacity : 0.85;
  const strokeOpacity = typeof style.strokeOpacity === "number" ? style.strokeOpacity : 1;
  const fillRgba = parseCssColorRgba(style.fillColor ?? "#3b82f6", fillOpacity);
  const strokeRgba = parseCssColorRgba(style.strokeColor ?? "#1e40af", strokeOpacity);
  const dim = batch.coordDimensions;
  const vertexCount = Math.floor(batch.coordinates.length / dim);
  const featureIndices = buildVertexFeatureIndices(batch);
  const isPath = batch.geometryType === "LineString" || batch.geometryType === "MultiLineString";
  // Paths carry stroke opacity even when classified via graduated/categorized ramps.
  const classifiedBaseRgba = isPath ? strokeRgba : fillRgba;
  const featureFillColors = resolveFeatureColors(batch, classifiedBaseRgba, options);
  const { colors: vertexFillColors, vertexFilter } = expandFeatureColorsToVertices(
    featureFillColors,
    featureIndices,
    options.filterMask,
  );

  const vertexStrokeColors = new Uint8Array(vertexCount * 4);
  for (let v = 0; v < vertexCount; v++) {
    const visible = !vertexFilter || vertexFilter[v] === 1;
    const vo = v * 4;
    vertexStrokeColors[vo] = strokeRgba[0];
    vertexStrokeColors[vo + 1] = strokeRgba[1];
    vertexStrokeColors[vo + 2] = strokeRgba[2];
    vertexStrokeColors[vo + 3] = visible ? strokeRgba[3] : 0;
  }

  if (batch.geometryType === "Point" || batch.geometryType === "MultiPoint") {
    const radius = typeof style.circleRadius === "number" ? style.circleRadius : 5;
    const radii = new Float32Array(vertexCount);
    radii.fill(radius);
    return {
      kind: "points",
      length: vertexCount,
      featureIndices,
      attributes: {
        getPosition: { value: batch.coordinates, size: dim },
        getFillColor: { value: vertexFillColors, size: 4, normalized: true },
        getLineColor: { value: vertexStrokeColors, size: 4, normalized: true },
        getRadius: { value: radii, size: 1 },
        ...(vertexFilter ? { getFilterValue: { value: vertexFilter, size: 1 } } : {}),
      },
    };
  }

  if (isPath) {
    const rawOffsets = batch.geometryType === "LineString" ? batch.geomOffsets : batch.ringOffsets;
    const partCount = rawOffsets ? Math.max(0, rawOffsets.length - 1) : 0;
    const startIndices = new Uint32Array(partCount + 1);
    if (rawOffsets) {
      for (let i = 0; i <= partCount; i++) startIndices[i] = rawOffsets[i];
    }
    const lineWidth = typeof style.strokeWidth === "number" ? style.strokeWidth : 2;
    const widths = new Float32Array(vertexCount);
    widths.fill(lineWidth);
    const lineColors =
      options.graduated || options.categorized ? vertexFillColors : vertexStrokeColors;
    return {
      kind: "paths",
      length: partCount,
      startIndices,
      featureIndices,
      attributes: {
        getPath: { value: batch.coordinates, size: dim },
        getColor: { value: lineColors, size: 4, normalized: true },
        getWidth: { value: widths, size: 1 },
        ...(vertexFilter ? { getFilterValue: { value: vertexFilter, size: 1 } } : {}),
      },
    };
  }

  // Polygon / MultiPolygon: build a deck.gl BinaryFeatureCollection with
  // pre-triangulated indices (handling outer + interior hole rings) so
  // GeoJsonLayer renders fills via SolidPolygonLayer and strokes via PathLayer
  // with zero coordinate copying.
  const ringOffsets = batch.ringOffsets ?? new Int32Array([0]);
  const ringIndices = new Uint32Array(ringOffsets.length);
  for (let i = 0; i < ringOffsets.length; i++) ringIndices[i] = ringOffsets[i];

  const geomOffsets = batch.geomOffsets ?? new Int32Array([0]);
  const polygonCount = Math.max(0, geomOffsets.length - 1);
  const startIndices = new Uint32Array(polygonCount + 1);
  const triangleList: number[] = [];

  for (let p = 0; p < polygonCount; p++) {
    const ringStart = geomOffsets[p];
    const ringEnd = geomOffsets[p + 1];
    startIndices[p] = ringStart < ringIndices.length ? ringIndices[ringStart] : vertexCount;
    if (ringEnd > ringStart && ringEnd <= ringIndices.length) {
      triangulatePolygonRingsInto(
        batch.coordinates,
        dim,
        ringIndices,
        ringStart,
        ringEnd,
        triangleList,
      );
    }
  }
  const lastRing = geomOffsets[polygonCount] ?? 0;
  startIndices[polygonCount] = lastRing < ringIndices.length ? ringIndices[lastRing] : vertexCount;

  const triangles = new Uint32Array(triangleList);
  const polygonLineWidth = typeof style.strokeWidth === "number" ? style.strokeWidth : 1;
  const polygonLineWidths = new Float32Array(vertexCount);
  polygonLineWidths.fill(polygonLineWidth);

  const emptyPositions = new Float64Array(0);
  const emptyIds = new Uint32Array(0);

  return {
    kind: "polygons",
    shape: "binary-feature-collection",
    length: polygonCount,
    startIndices,
    ringIndices,
    featureIndices,
    triangles,
    points: {
      type: "Point",
      positions: { value: emptyPositions, size: dim },
      globalFeatureIds: { value: emptyIds, size: 1 },
      featureIds: { value: emptyIds, size: 1 },
      properties: [],
      numericProps: {},
    },
    lines: {
      type: "LineString",
      positions: { value: emptyPositions, size: dim },
      pathIndices: { value: new Uint32Array([0]), size: 1 },
      globalFeatureIds: { value: emptyIds, size: 1 },
      featureIds: { value: emptyIds, size: 1 },
      properties: [],
      numericProps: {},
    },
    polygons: {
      type: "Polygon",
      positions: { value: batch.coordinates, size: dim },
      polygonIndices: { value: startIndices, size: 1 },
      primitivePolygonIndices: { value: ringIndices, size: 1 },
      triangles: { value: triangles, size: 1 },
      globalFeatureIds: { value: featureIndices, size: 1 },
      featureIds: { value: featureIndices, size: 1 },
      properties: [],
      numericProps: {},
      attributes: {
        getFillColor: { value: vertexFillColors, size: 4, normalized: true },
        getLineColor: { value: vertexStrokeColors, size: 4, normalized: true },
        getColor: { value: vertexStrokeColors, size: 4, normalized: true },
        getWidth: { value: polygonLineWidths, size: 1 },
        getLineWidth: { value: polygonLineWidths, size: 1 },
        ...(vertexFilter ? { getFilterValue: { value: vertexFilter, size: 1 } } : {}),
      },
    },
  };
}

interface EarNode {
  i: number;
  x: number;
  y: number;
  prev: EarNode;
  next: EarNode;
}

function earCross(a: EarNode, b: EarNode, c: EarNode): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function earPointsEqual(a: EarNode, b: EarNode): boolean {
  return a.x === b.x && a.y === b.y;
}

function pointInCcwTriangle(a: EarNode, b: EarNode, c: EarNode, p: EarNode): boolean {
  return earCross(a, b, p) >= 0 && earCross(b, c, p) >= 0 && earCross(c, a, p) >= 0;
}

function ringSignedArea2(
  coords: Float64Array,
  dim: 2 | 3,
  vStart: number,
  vEnd: number,
): number {
  let sum = 0;
  for (let i = vStart, j = vEnd - 1; i < vEnd; j = i++) {
    const xi = coords[i * dim];
    const yi = coords[i * dim + 1];
    const xj = coords[j * dim];
    const yj = coords[j * dim + 1];
    sum += xj * yi - xi * yj;
  }
  return sum;
}

function buildRingLinkedList(
  coords: Float64Array,
  dim: 2 | 3,
  vStart: number,
  vEnd: number,
  wantCcw: boolean,
): EarNode | null {
  let end = vEnd;
  // Drop duplicate closing vertex while keeping original vertex indices intact.
  while (
    end - vStart > 1 &&
    coords[(end - 1) * dim] === coords[vStart * dim] &&
    coords[(end - 1) * dim + 1] === coords[vStart * dim + 1]
  ) {
    end -= 1;
  }
  if (end - vStart < 3) return null;

  const isCcw = ringSignedArea2(coords, dim, vStart, end) > 0;
  const forward = isCcw === wantCcw;
  let last: EarNode | null = null;
  let head: EarNode | null = null;

  const appendVertex = (v: number) => {
    const x = coords[v * dim];
    const y = coords[v * dim + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (last && last.x === x && last.y === y) return;
    const node = { i: v, x, y } as EarNode;
    if (!head) {
      node.prev = node;
      node.next = node;
      head = node;
      last = node;
    } else {
      node.prev = last!;
      node.next = head;
      last!.next = node;
      head.prev = node;
      last = node;
    }
  };

  if (forward) {
    for (let v = vStart; v < end; v++) appendVertex(v);
  } else {
    for (let v = end - 1; v >= vStart; v--) appendVertex(v);
  }

  if (head && last && head !== last && earPointsEqual(head, last)) {
    removeEarNode(last);
  }
  return filterCollinearNodes(head);
}

function removeEarNode(node: EarNode): void {
  node.prev.next = node.next;
  node.next.prev = node.prev;
}

function filterCollinearNodes(start: EarNode | null): EarNode | null {
  if (!start) return null;
  let head = start;
  let p = head;
  let again = true;
  while (again) {
    again = false;
    if (p === p.next || p.next === p.prev) return null;
    if (earPointsEqual(p, p.next) || earCross(p.prev, p, p.next) === 0) {
      removeEarNode(p);
      head = p.prev;
      p = head;
      again = true;
      continue;
    }
    p = p.next;
    if (p !== head) again = true;
  }
  return head;
}

function findLeftmostNode(start: EarNode): EarNode {
  let p = start;
  let leftmost = start;
  do {
    if (p.x < leftmost.x || (p.x === leftmost.x && p.y < leftmost.y)) {
      leftmost = p;
    }
    p = p.next;
  } while (p !== start);
  return leftmost;
}

function findHoleBridge(hole: EarNode, outerNode: EarNode): EarNode | null {
  let p = outerNode;
  const hx = hole.x;
  const hy = hole.y;
  let qx = -Infinity;
  let bridge: EarNode | null = null;

  // Cast a horizontal ray to -Infinity from `hole` to locate the closest outer edge.
  // Because the outer ring is CCW (interior on the left), the first boundary crossed
  // travelling in -X is always a downward-going edge (p.y >= hy >= p.next.y).
  do {
    if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
      const x = p.x + ((hy - p.y) * (p.next.x - p.x)) / (p.next.y - p.y);
      if (x <= hx && x > qx) {
        qx = x;
        bridge = p.x < p.next.x ? p : p.next;
        if (x === hx) return bridge;
      }
    }
    p = p.next;
  } while (p !== outerNode);

  if (!bridge) return null;

  // Look for any reflex vertex inside triangle (hole, intersection, bridge).
  const stop = bridge;
  const mx = bridge.x;
  const my = bridge.y;
  let tanMin = Infinity;
  p = bridge;

  do {
    if (
      hx >= p.x &&
      p.x >= mx &&
      hx !== p.x &&
      pointInCcwTriangle(
        hy < my ? hole : { i: -1, x: qx, y: hy, prev: hole, next: hole },
        bridge,
        hy < my ? { i: -1, x: qx, y: hy, prev: hole, next: hole } : hole,
        p,
      )
    ) {
      const tan = Math.abs(hy - p.y) / (hx - p.x);
      if (
        (tan < tanMin ||
          (tan === tanMin &&
            (p.x > bridge.x ||
              (p.x === bridge.x && Math.abs(p.y - hy) < Math.abs(bridge.y - hy))))) &&
        earCross(p.prev, p, p.next) < 0
      ) {
        bridge = p;
        tanMin = tan;
      }
    }
    p = p.next;
  } while (p !== stop);

  return bridge;
}

function spliceHoleBridge(outer: EarNode, hole: EarNode): EarNode {
  const outerCopy: EarNode = {
    i: outer.i,
    x: outer.x,
    y: outer.y,
    prev: outer,
    next: outer.next,
  };
  const holeCopy: EarNode = {
    i: hole.i,
    x: hole.x,
    y: hole.y,
    prev: hole.prev,
    next: outerCopy,
  };
  outerCopy.prev = holeCopy;
  outer.next.prev = outerCopy;
  hole.prev.next = holeCopy;
  outer.next = hole;
  hole.prev = outer;
  return outer;
}

function isValidEar(ear: EarNode): boolean {
  const a = ear.prev;
  const b = ear;
  const c = ear.next;
  if (earCross(a, b, c) <= 0) return false;

  let p = c.next;
  while (p !== a) {
    if (
      !earPointsEqual(p, a) &&
      !earPointsEqual(p, b) &&
      !earPointsEqual(p, c) &&
      pointInCcwTriangle(a, b, c, p) &&
      earCross(p.prev, p, p.next) <= 0
    ) {
      return false;
    }
    p = p.next;
  }
  return true;
}

/**
 * Triangulate one polygon (outer ring + optional interior hole rings) directly
 * over a contiguous coordinate buffer, appending vertex indices into `out`.
 */
export function triangulatePolygonRingsInto(
  coords: Float64Array,
  dim: 2 | 3,
  ringIndices: ArrayLike<number>,
  ringStart: number,
  ringEnd: number,
  out: number[],
): void {
  if (ringEnd <= ringStart) return;
  let outer = buildRingLinkedList(
    coords,
    dim,
    ringIndices[ringStart],
    ringIndices[ringStart + 1],
    true,
  );
  if (!outer) return;

  // Bridge interior hole rings into the outer ring in leftmost-first order.
  if (ringEnd - ringStart > 1) {
    const holes: EarNode[] = [];
    for (let r = ringStart + 1; r < ringEnd; r++) {
      const holeList = buildRingLinkedList(coords, dim, ringIndices[r], ringIndices[r + 1], false);
      if (holeList) {
        holes.push(findLeftmostNode(holeList));
      }
    }
    holes.sort((a, b) => a.x - b.x || a.y - b.y);
    for (const hole of holes) {
      const bridge = findHoleBridge(hole, outer);
      if (bridge) {
        outer = spliceHoleBridge(bridge, hole);
      }
    }
  }

  // Ear-clipping loop with bounded stall recovery for near-degenerate rings.
  let ear = outer;
  let stop = outer;
  let relaxedPass = false;
  let safetyLimit = 0;
  let countNode = outer;
  do {
    safetyLimit += 1;
    countNode = countNode.next;
  } while (countNode !== outer);
  let remainingSteps = Math.max(16, safetyLimit * safetyLimit + 16);

  while (ear.prev !== ear.next && remainingSteps > 0) {
    remainingSteps -= 1;
    const prev = ear.prev;
    const next = ear.next;

    if (earPointsEqual(prev, ear) || earPointsEqual(ear, next) || earCross(prev, ear, next) === 0) {
      removeEarNode(ear);
      ear = next;
      stop = next;
      continue;
    }

    if (isValidEar(ear) || (relaxedPass && earCross(prev, ear, next) >= 0)) {
      out.push(prev.i, ear.i, next.i);
      removeEarNode(ear);
      ear = next.next;
      stop = next.next;
      relaxedPass = false;
      continue;
    }

    ear = next;
    if (ear === stop) {
      if (!relaxedPass) {
        relaxedPass = true;
      } else {
        // Degenerate/self-intersecting fallback: emit fan triangle and advance.
        out.push(ear.prev.i, ear.i, ear.next.i);
        removeEarNode(ear);
        ear = ear.next;
        stop = ear;
      }
    }
  }
}

/**
 * Produce a complete deck.gl layer descriptor for a {@link GeoArrowBatch},
 * selecting `ScatterplotLayer`, `PathLayer`, or binary `GeoJsonLayer` from the
 * batch geometry type. Per-vertex colors already encode `fillOpacity` and
 * `strokeOpacity`, so global `opacity` defaults to `1` to avoid double
 * attenuation unless a layer-level `options.opacity` is explicitly supplied.
 */
export function buildGeoArrowDeckLayerDescriptor(
  id: string,
  batch: GeoArrowBatch,
  options: GeoArrowDeckOptions = {},
): GeoArrowDeckLayerDescriptor {
  const data = buildGeoArrowBinaryData(batch, options);
  const layerType =
    data.kind === "points"
      ? "ScatterplotLayer"
      : data.kind === "paths"
        ? "PathLayer"
        : "GeoJsonLayer";
  const widthUnits = options.style?.strokeWidthUnit === "meters" ? "meters" : "pixels";
  const positionFormat: "XY" | "XYZ" = batch.coordDimensions === 3 ? "XYZ" : "XY";
  const opacity =
    typeof options.opacity === "number" && Number.isFinite(options.opacity)
      ? Math.max(0, Math.min(1, options.opacity))
      : 1;
  const strokeWidth = options.style?.strokeWidth;
  const strokeOpacity = options.style?.strokeOpacity;
  const stroked =
    data.kind !== "paths" &&
    (strokeWidth === undefined || strokeWidth > 0) &&
    (strokeOpacity === undefined || strokeOpacity > 0);
  return {
    layerType,
    id,
    data,
    visible: options.visible ?? true,
    pickable: true,
    stroked,
    filled: data.kind !== "paths",
    extruded: false,
    opacity,
    positionFormat,
    ...(options.beforeId ? { beforeId: options.beforeId } : {}),
    ...(data.kind === "points" ? { radiusUnits: "pixels" as const } : {}),
    ...(data.kind === "paths" ? { widthUnits, _pathType: "open" as const } : {}),
    ...(data.kind === "polygons" ? { lineWidthUnits: widthUnits } : {}),
  };
}

/**
 * Build {@link GeoArrowDeckOptions} from a store {@link GeoLibreLayer}'s style
 * (including graduated and categorized color ramps) plus runtime overrides.
 */
export function buildGeoArrowDeckOptionsFromLayer(
  layer: GeoLibreLayer,
  overrides?: {
    filterMask?: Uint8Array;
    opacity?: number;
    beforeId?: string;
  },
): GeoArrowDeckOptions {
  const style = layer.style;
  let graduated: GeoArrowDeckOptions["graduated"];
  let categorized: GeoArrowDeckOptions["categorized"];

  if (
    style.vectorStyleMode === "graduated" &&
    style.vectorStyleProperty &&
    Array.isArray(style.vectorStyleStops) &&
    style.vectorStyleStops.length > 0
  ) {
    const numericStops = style.vectorStyleStops
      .filter((stop) => typeof stop.value === "number" && Number.isFinite(stop.value))
      .map((stop) => ({ value: stop.value as number, color: stop.color }));
    if (numericStops.length > 0) {
      graduated = { field: style.vectorStyleProperty, stops: numericStops };
    }
  } else if (
    style.vectorStyleMode === "categorized" &&
    style.vectorStyleProperty &&
    Array.isArray(style.vectorStyleStops) &&
    style.vectorStyleStops.length > 0
  ) {
    const colors: Record<string, string> = {};
    for (const stop of style.vectorStyleStops) {
      colors[String(stop.value)] = stop.color;
    }
    categorized = {
      field: style.vectorStyleProperty,
      colors,
      fallbackColor: style.fillColor,
    };
  }

  return {
    style,
    visible: layer.visible,
    opacity: overrides?.opacity ?? layer.opacity,
    ...(overrides?.beforeId ? { beforeId: overrides.beforeId } : {}),
    ...(overrides?.filterMask ? { filterMask: overrides.filterMask } : {}),
    ...(graduated ? { graduated } : {}),
    ...(categorized ? { categorized } : {}),
  };
}

/**
 * Decide whether a store layer with a resolved {@link GeoArrowBatch} should
 * render directly through the zero-copy GeoArrow deck.gl binary path instead of
 * materializing GeoJSON for MapLibre.
 */
export function canRenderLayerWithGeoArrowDeck(
  layer: GeoLibreLayer,
  geoarrow: GeoArrowBatch | undefined,
): boolean {
  if (layer.type !== "geojson" || !geoarrow || geoarrow.featureCount <= 0) return false;
  if (layer.metadata?.externalNativeLayer === true) return false;
  if (layer.metadata?.geoarrowDeck === false) return false;
  if (layer.metadata?.geoarrowDeck === true) return true;
  // Auto-select the binary deck path only when the layer has no inline GeoJSON
  // (backed purely by `geoarrow` or out-of-store `datasetId`) and uses styles
  // directly supported by the binary GPU renderer.
  if (layer.geojson) return false;
  const style = layer.style;
  if (style.extrusionEnabled) return false;
  if (styleValue(style, "elevation3dEnabled") === true) return false;
  if (styleValue(style, "invertedFillEnabled") === true) return false;
  if (style.fillPattern && style.fillPattern !== "none") return false;
  if (style.markerEnabled) return false;
  if (style.simpleStyleEnabled) return false;
  if (style.pointRenderer && style.pointRenderer !== "single") return false;
  if (style.labels?.enabled) return false;
  if (style.lineDecoration && style.lineDecoration !== "none") return false;
  if (style.geometryGenerator && style.geometryGenerator !== "none") return false;
  if (style.proportionalSizeEnabled) return false;
  if (style.vectorStyleMode === "rule-based" || style.vectorStyleMode === "expression") {
    return false;
  }
  if (layer.metadata?.featureFilter || layer.metadata?.quickFilters) return false;
  return true;
}

let sharedGeoArrowDeckOverlayHost: GeoArrowDeckOverlayHost | null = null;

/** Register (or clear with `null`) the shared GeoArrow deck.gl overlay host bridge. */
export function setGeoArrowDeckOverlayHost(host: GeoArrowDeckOverlayHost | null): void {
  sharedGeoArrowDeckOverlayHost = host;
}

/** Read the currently registered shared GeoArrow deck.gl overlay host, if any. */
export function getGeoArrowDeckOverlayHost(): GeoArrowDeckOverlayHost | null {
  return sharedGeoArrowDeckOverlayHost;
}
