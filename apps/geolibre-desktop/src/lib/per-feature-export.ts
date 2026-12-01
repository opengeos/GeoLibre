/**
 * Per-feature map image export (GH #3456).
 *
 * Pure, framework-free helpers for planning per-feature crops, computing padded
 * geographic bounding boxes, sanitizing and deduplicating filenames, rasterizing
 * feature masks onto the output pixel grid, building metadata/manifest JSON,
 * packaging a ZIP archive with fflate, and driving a map camera safely with
 * guaranteed camera restoration.
 */
import { featureSelectionId, type GeoLibreLayer, type MapViewState } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { isFullViewportMapCanvas } from "@geolibre/map/map-capture";
import { strToU8, zip, zipSync, type Zippable } from "fflate";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import { atlasCamera } from "./print-atlas-camera";
import { atlasViewportFrame } from "./print-atlas";
import { engineStyleMap } from "./engine-style-map";
import { saveBinaryFileWithFallback } from "./tauri-io";

/** Geographic bounding box as `[west, south, east, north]` in WGS 84 degrees. */
export type FeatureBounds = [number, number, number, number];

/** Which features of the chosen vector layer to export. */
export type FeatureExportScope = "all" | "selected";

/** Mask PNG output style: binary white-on-black mask for ML, or transparent RGBA cutout. */
export type FeatureMaskMode = "binary" | "cutout";

/** Standard square chip presets offered in the export dialog (in pixels). */
export const CHIP_SIZE_PRESETS = [256, 512, 1024] as const;

export const DEFAULT_CHIP_SIZE = 512;
export const MIN_CHIP_SIZE = 32;
export const MAX_CHIP_SIZE = 4096;
export const DEFAULT_PADDING_PCT = 20;
export const MAX_PADDING_PCT = 200;
export const DEFAULT_POINT_MIN_SPAN_DEG = 0.002;
export const LARGE_EXPORT_WARNING_THRESHOLD = 100;

/** CSS-pixel crop rectangle within the live map viewport. */
export interface ViewportCropRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Symmetric fitBounds padding paired with its matching viewport crop rectangle. */
export interface ViewportCropFrame {
  padding: { top: number; right: number; bottom: number; left: number };
  crop: ViewportCropRect;
}

/** User-configurable options for per-feature image export. */
export interface PerFeatureExportOptions {
  scope: FeatureExportScope;
  selectedFeatureIds?: ReadonlySet<string> | readonly string[];
  nameField?: string;
  width: number;
  height: number;
  paddingPct: number;
  pointMinSpanDeg?: number;
  includeMask: boolean;
  maskMode?: FeatureMaskMode;
  includeBboxJson: boolean;
  maxFeatures?: number | null;
}

/** One validated feature resolved to its deterministic filename and bounds. */
export interface PreparedFeatureExportItem {
  /** 0-based index in the export sequence. */
  index: number;
  /** 0-based index in the source FeatureCollection. */
  sourceIndex: number;
  featureId: string | number | null;
  selectionId: string;
  /** Sanitized, collision-free file stem (without extension). */
  baseName: string;
  feature: Feature;
  geometry: Geometry;
  properties: Record<string, unknown>;
  /** Tight WGS 84 bounds of the feature geometry (unwrapped if crossing antimeridian). */
  featureBounds: FeatureBounds;
  /** Padded bounds used to fit the camera. */
  paddedBounds: FeatureBounds;
}

/** Result of filtering and planning a feature collection for image export. */
export interface PreparedFeatureExportPlan {
  items: PreparedFeatureExportItem[];
  totalInScope: number;
  skippedInvalid: number;
  truncated: number;
}

/** Compact per-feature metadata written to `<name>_bbox.json`. */
export interface FeatureBboxMetadata {
  name: string;
  featureId: string | number | null;
  featureIndex: number;
  geometryType: string;
  crs: "EPSG:4326";
  /** Actual WGS 84 `[west, south, east, north]` extent of the rendered chip image. */
  bbox: FeatureBounds;
  /** Tight WGS 84 `[west, south, east, north]` extent of the feature geometry itself. */
  featureBbox: FeatureBounds;
  width: number;
  height: number;
  imageFile: string;
  maskFile: string | null;
  properties: Record<string, unknown>;
}

/** One entry in `manifest.json`. */
export interface PerFeatureManifestItem extends FeatureBboxMetadata {
  bboxFile: string | null;
}

/** Top-level `manifest.json` index bundled into the exported ZIP archive. */
export interface PerFeatureExportManifest {
  version: 1;
  generatedAt: string;
  layerId: string;
  layerName: string;
  crs: "EPSG:4326";
  width: number;
  height: number;
  paddingPct: number;
  maskMode: FeatureMaskMode | null;
  totalFeatures: number;
  exportedCount: number;
  skippedCount: number;
  items: PerFeatureManifestItem[];
}

/** Encoded payload for one exported feature chip ready to be zipped. */
export interface PackagedFeatureChip {
  baseName: string;
  imagePng: Uint8Array;
  maskPng?: Uint8Array | null;
  metadata: FeatureBboxMetadata;
  includeBboxJson: boolean;
}

/** Minimal 2D canvas drawing context surface needed for mask rasterization. */
export interface MaskCanvasContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  globalCompositeOperation: GlobalCompositeOperation;
  save(): void;
  restore(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  fill(fillRule?: CanvasFillRule): void;
  stroke(): void;
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw?: number, dh?: number): void;
}

/** Options controlling geometry mask rasterization. */
export interface DrawGeometryMaskOptions {
  /** Background fill color, or `null` to leave the canvas transparent. */
  background?: string | null;
  /** Foreground fill/stroke color for the feature geometry. */
  foreground?: string;
  /** Stroke width in output pixels for LineString/MultiLineString geometries. */
  lineWidth?: number;
  /** Circle radius in output pixels for Point/MultiPoint geometries. */
  pointRadius?: number;
}

/**
 * Abstraction over the live map camera and canvas capture so the export loop
 * can be tested without a WebGL map while driving real MapLibre/Mapbox/ArcGIS
 * engines in production.
 */
export interface PerFeatureCaptureDriver {
  readView(): MapViewState;
  restoreView(view: MapViewState): Promise<void>;
  getViewportSize(): { width: number; height: number };
  fitBounds(bounds: FeatureBounds, padding: ViewportCropFrame["padding"]): Promise<void>;
  settle(): Promise<void>;
  captureChip(args: {
    item: PreparedFeatureExportItem;
    crop: ViewportCropRect;
    viewportWidth: number;
    viewportHeight: number;
    outputWidth: number;
    outputHeight: number;
    includeMask: boolean;
    maskMode: FeatureMaskMode;
  }): Promise<{
    imagePng: Uint8Array;
    maskPng: Uint8Array | null;
    chipBounds: FeatureBounds;
  }>;
}

/** Progress and cancellation hooks for {@link exportPerFeatureImages}. */
export interface PerFeatureExportCallbacks {
  onProgress?: (current: number, total: number, featureName: string) => void;
  onBeforeSave?: () => void;
  /**
   * Optional predicate checked in `finally` before restoring `initialView`.
   * Return `false` when the project was replaced mid-export so the previous
   * project's camera is never applied over the newly loaded project.
   */
  shouldRestoreView?: () => boolean;
  signal?: AbortSignal;
  now?: () => string;
}

/** Result returned by {@link exportPerFeatureImages}. */
export interface PerFeatureExportResult {
  zipBytes: Uint8Array;
  manifest: PerFeatureExportManifest;
  filename: string;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_STEM_LENGTH = 80;

function walkGeometryPositions(geometry: Geometry, visit: (pos: Position) => void): void {
  if (geometry.type === "GeometryCollection") {
    for (const child of geometry.geometries) {
      if (child) walkGeometryPositions(child, visit);
    }
    return;
  }
  const walkCoords = (coords: unknown): void => {
    if (!Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === "number") {
      visit(coords as Position);
      return;
    }
    for (const part of coords) walkCoords(part);
  };
  walkCoords(geometry.coordinates);
}

/**
 * Compute the `[west, south, east, north]` geographic bounding box of a GeoJSON
 * geometry, including GeometryCollections. Features crossing the antimeridian
 * return an unwrapped box (`east > 180`) suitable for camera fitting.
 *
 * Returns `null` when the geometry is missing or contains no finite positions.
 */
export function computeFeatureBounds(geometry: Geometry | null | undefined): FeatureBounds | null {
  if (!geometry) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  let wShifted = Infinity;
  let eShifted = -Infinity;

  walkGeometryPositions(geometry, (pos) => {
    const [x, y] = pos;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    w = Math.min(w, x);
    s = Math.min(s, y);
    e = Math.max(e, x);
    n = Math.max(n, y);
    const shifted = x < 0 ? x + 360 : x;
    wShifted = Math.min(wShifted, shifted);
    eShifted = Math.max(eShifted, shifted);
  });

  if (!Number.isFinite(w) || !Number.isFinite(s) || !Number.isFinite(e) || !Number.isFinite(n)) {
    return null;
  }
  if (e - w > 180 && eShifted - wShifted < e - w) {
    return [wShifted, s, eShifted, n];
  }
  return [w, s, e, n];
}

/**
 * Wrap a longitude into `[-180, 180]`, preserving exact `-180` and `180`.
 */
export function normalizeLongitude(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  if (lng >= -180 && lng <= 180) return lng;
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 && lng > 0 ? 180 : wrapped;
}

/**
 * Normalize a geographic bounding box into standard WGS 84 `[west, south, east, north]`
 * coordinates (`lng` in `[-180, 180]`, `lat` clamped to `[-90, 90]`).
 * Antimeridian-crossing extents follow RFC 7946 (`west > east`).
 */
export function normalizeWgs84Bbox(bounds: FeatureBounds): FeatureBounds {
  const [w, s, e, n] = bounds;
  const west = normalizeLongitude(w);
  const east = normalizeLongitude(e);
  const south = Math.max(-90, Math.min(90, s));
  const north = Math.max(-90, Math.min(90, n));
  return [west, Math.min(south, north), east, Math.max(south, north)];
}

const DEGENERATE_SPAN_EPS = 1e-9;

/**
 * Expand a feature bounding box by a symmetric padding percentage and ensure a
 * sensible minimum geographic extent for Point and degenerate linear features.
 * Non-degenerate polygons (including small building footprints) preserve their
 * true scale rather than being forced out to `minSpanDeg`. Latitudes are
 * clamped to Web Mercator's renderable `[-85, 85]` range without ever
 * inverting `south > north`.
 *
 * @param bounds - Tight `[west, south, east, north]` bounds of the feature.
 * @param paddingPct - Padding percentage applied to each side (`20` = 20% per side).
 * @param minSpanDeg - Minimum span in degrees for point/degenerate features (default `0.002`).
 */
export function computePaddedFeatureBounds(
  bounds: FeatureBounds,
  paddingPct: number,
  minSpanDeg = DEFAULT_POINT_MIN_SPAN_DEG,
): FeatureBounds {
  let [w, s, e, n] = bounds;
  const pct = Number.isFinite(paddingPct) ? Math.max(0, Math.min(MAX_PADDING_PCT, paddingPct)) : 0;
  const safeMinSpan =
    Number.isFinite(minSpanDeg) && minSpanDeg > 0 ? minSpanDeg : DEFAULT_POINT_MIN_SPAN_DEG;

  const rawSpanX = Math.max(0, e - w);
  const rawSpanY = Math.max(0, n - s);
  const degenerateX = rawSpanX <= DEGENERATE_SPAN_EPS;
  const degenerateY = rawSpanY <= DEGENERATE_SPAN_EPS;

  if (degenerateX && degenerateY) {
    // Point or coincident vertices: frame using the configured point extent.
    const cx = (w + e) / 2;
    const cy = (s + n) / 2;
    w = cx - safeMinSpan / 2;
    e = cx + safeMinSpan / 2;
    s = cy - safeMinSpan / 2;
    n = cy + safeMinSpan / 2;
  } else if (degenerateX) {
    // Purely vertical line: give X a small proportional non-zero span.
    const cx = (w + e) / 2;
    const span = Math.max(1e-6, Math.min(safeMinSpan, rawSpanY * 0.1));
    w = cx - span / 2;
    e = cx + span / 2;
  } else if (degenerateY) {
    // Purely horizontal line: give Y a small proportional non-zero span.
    const cy = (s + n) / 2;
    const span = Math.max(1e-6, Math.min(safeMinSpan, rawSpanX * 0.1));
    s = cy - span / 2;
    n = cy + span / 2;
  }

  const spanX = e - w;
  const spanY = n - s;
  const padX = (spanX * pct) / 100;
  const padY = (spanY * pct) / 100;
  w -= padX;
  e += padX;
  s -= padY;
  n += padY;

  // Clamp latitude to Web Mercator bounds and guarantee non-inverted height.
  s = Math.max(-85, Math.min(85, s));
  n = Math.max(-85, Math.min(85, n));
  if (n - s <= DEGENERATE_SPAN_EPS) {
    const half = Math.min(safeMinSpan / 2, 85);
    const cy = Math.max(-85 + half, Math.min(85 - half, (s + n) / 2));
    s = cy - half;
    n = cy + half;
  }

  return [w, s, e, n];
}

/**
 * Clamp and round a pixel dimension into `[MIN_CHIP_SIZE, MAX_CHIP_SIZE]`.
 */
export function clampChipDimension(value: number, fallback = DEFAULT_CHIP_SIZE): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(MIN_CHIP_SIZE, Math.min(MAX_CHIP_SIZE, Math.round(value)));
}

/** Parsed raw numeric inputs from the Per-Feature Export dialog form. */
export interface ParsedPerFeatureExportInputs {
  width: number;
  height: number;
  paddingPct: number;
  maxFeatures: number | null;
}

export type PerFeatureExportValidationError =
  | "invalidSize"
  | "invalidPadding"
  | "invalidMaxFeatures";

function parseStrictInteger(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

/** Parse raw form strings into numeric values (invalid entries become NaN). */
export function parsePerFeatureExportInputs(raw: {
  widthInput: string;
  heightInput: string;
  paddingInput: string;
  maxFeaturesInput: string;
}): ParsedPerFeatureExportInputs {
  return {
    width: parseStrictInteger(raw.widthInput),
    height: parseStrictInteger(raw.heightInput),
    paddingPct: raw.paddingInput.trim() === "" ? Number.NaN : Number(raw.paddingInput),
    maxFeatures:
      raw.maxFeaturesInput.trim() === "" ? null : parseStrictInteger(raw.maxFeaturesInput),
  };
}

/** Validate parsed dialog inputs, returning the first error code or `null` when valid. */
export function validatePerFeatureExportInputs(
  parsed: ParsedPerFeatureExportInputs,
): PerFeatureExportValidationError | null {
  if (
    !Number.isFinite(parsed.width) ||
    !Number.isFinite(parsed.height) ||
    parsed.width < MIN_CHIP_SIZE ||
    parsed.width > MAX_CHIP_SIZE ||
    parsed.height < MIN_CHIP_SIZE ||
    parsed.height > MAX_CHIP_SIZE
  ) {
    return "invalidSize";
  }
  if (
    !Number.isFinite(parsed.paddingPct) ||
    parsed.paddingPct < 0 ||
    parsed.paddingPct > MAX_PADDING_PCT
  ) {
    return "invalidPadding";
  }
  if (
    parsed.maxFeatures !== null &&
    (!Number.isFinite(parsed.maxFeatures) || parsed.maxFeatures < 1)
  ) {
    return "invalidMaxFeatures";
  }
  return null;
}

/**
 * Sanitize an attribute value into a filesystem-safe, deterministic file stem.
 * Strips path separators, control characters, and unsafe punctuation, guards
 * against `.` / `..` and Windows reserved device names, and returns `""` when
 * nothing usable remains.
 */
export function sanitizeFeatureFileStem(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "object") return "";
  const text = String(raw).normalize("NFC").trim();
  if (!text) return "";

  let cleaned = text
    // Replace path separators, filesystem-unsafe chars, and whitespace (including tabs/newlines) with underscores.
    .replace(/[/\\:*?"<>|\s]+/g, "_")
    // Strip remaining C0 control chars and DEL.
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    // Remove anything outside Unicode letters, numbers, dots, hyphens, underscores.
    .replace(/[^\p{L}\p{N}._-]+/gu, "")
    .replace(/_+/g, "_")
    // Trim leading/trailing dots, underscores, and hyphens.
    .replace(/^[._-]+|[._-]+$/g, "");

  if (!cleaned || cleaned === "." || cleaned === "..") return "";

  // Guard Windows reserved device names (including dotted forms like `CON.1`).
  const firstSegment = cleaned.split(".")[0];
  if (WINDOWS_RESERVED_NAME_RE.test(firstSegment)) {
    cleaned = `${firstSegment}_feature${cleaned.slice(firstSegment.length)}`;
  }

  if (cleaned.length > MAX_STEM_LENGTH) {
    cleaned = cleaned.slice(0, MAX_STEM_LENGTH).replace(/[._-]+$/g, "");
  }
  return cleaned;
}

/**
 * Build a zero-padded deterministic fallback stem (`feature_0001`, `feature_0002`, ...).
 */
export function fallbackFeatureFileStem(oneBasedIndex: number, totalCount: number): string {
  const digits = Math.max(4, String(Math.max(1, totalCount)).length);
  return `feature_${String(oneBasedIndex).padStart(digits, "0")}`;
}

function filenameCollisionKey(stem: string): string {
  return stem
    .normalize("NFC")
    .replace(/[ .]+$/g, "")
    .toLowerCase();
}

/** Options controlling which derived ZIP entry names are reserved during stem assignment. */
export interface AssignFeatureFileStemsOptions {
  includeMask?: boolean;
  includeBboxJson?: boolean;
}

function generatedFilenamesForStem(
  stem: string,
  includeMask: boolean,
  includeBboxJson: boolean,
): string[] {
  const names = [`${stem}.png`];
  if (includeMask) names.push(`${stem}_mask.png`);
  if (includeBboxJson) names.push(`${stem}_bbox.json`);
  return names;
}

/**
 * Assign unique, deterministic, filesystem-safe file stems for a list of features.
 * Reserves every generated archive entry (`<stem>.png`, optional `<stem>_mask.png`,
 * optional `<stem>_bbox.json`, plus `manifest.json`) case-insensitively so two
 * features such as `A` and `A_mask` can never overwrite each other's ZIP entries.
 */
export function assignFeatureFileStems(
  items: ReadonlyArray<{ sourceIndex: number; properties: Record<string, unknown> }>,
  nameField?: string,
  totalSourceCount = items.length,
  options: AssignFeatureFileStemsOptions = {},
): string[] {
  const includeMask = options.includeMask ?? true;
  const includeBboxJson = options.includeBboxJson ?? true;
  const usedFiles = new Set<string>([filenameCollisionKey("manifest.json")]);
  // Track the next candidate suffix per normalized base stem so thousands of
  // duplicate attribute values resolve in O(n) rather than O(n^2).
  const nextSuffix = new Map<string, number>();
  const trimmedField = nameField?.trim() ?? "";

  const hasCollision = (candidate: string): boolean =>
    generatedFilenamesForStem(candidate, includeMask, includeBboxJson).some((name) =>
      usedFiles.has(filenameCollisionKey(name)),
    );

  return items.map((item) => {
    const raw = trimmedField ? item.properties[trimmedField] : undefined;
    const base =
      sanitizeFeatureFileStem(raw) ||
      fallbackFeatureFileStem(item.sourceIndex + 1, Math.max(totalSourceCount, items.length));
    const baseKey = filenameCollisionKey(base);

    let candidate = base;
    if (hasCollision(candidate)) {
      let suffix = nextSuffix.get(baseKey) ?? 2;
      do {
        candidate = `${base}_${suffix}`;
        suffix += 1;
      } while (hasCollision(candidate));
      nextSuffix.set(baseKey, suffix);
    }
    for (const name of generatedFilenamesForStem(candidate, includeMask, includeBboxJson)) {
      usedFiles.add(filenameCollisionKey(name));
    }
    return candidate;
  });
}

/** Lightweight feature count summary used by the dialog without allocating stems or properties. */
export interface FeatureExportCounts {
  totalInScope: number;
  exportCount: number;
  skippedInvalid: number;
}

/**
 * Count exportable features in the chosen scope without copying properties or
 * deduplicating filenames, so UI edits remain responsive on large layers.
 */
export function countValidFeatures(
  collection: Pick<FeatureCollection, "features"> | null | undefined,
  options: {
    scope: FeatureExportScope;
    selectedFeatureIds?: ReadonlySet<string> | readonly string[];
    maxFeatures?: number | null;
  },
): FeatureExportCounts {
  const features = collection?.features ?? [];
  const selectedSet =
    options.scope === "selected"
      ? options.selectedFeatureIds instanceof Set
        ? options.selectedFeatureIds
        : new Set(options.selectedFeatureIds ?? [])
      : null;

  let totalInScope = 0;
  let skippedInvalid = 0;
  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    if (!feature) {
      skippedInvalid += 1;
      continue;
    }
    if (selectedSet && !selectedSet.has(featureSelectionId(feature, i))) continue;
    if (!feature.geometry || !computeFeatureBounds(feature.geometry)) {
      skippedInvalid += 1;
      continue;
    }
    totalInScope += 1;
  }

  const maxCap =
    typeof options.maxFeatures === "number" &&
    Number.isFinite(options.maxFeatures) &&
    options.maxFeatures > 0
      ? Math.floor(options.maxFeatures)
      : null;
  const exportCount = maxCap !== null ? Math.min(totalInScope, maxCap) : totalInScope;
  return { totalInScope, exportCount, skippedInvalid };
}

/**
 * Collect the union of attribute field names across features in first-seen order.
 */
export function listFeatureAttributeFields(
  collection: Pick<FeatureCollection, "features"> | null | undefined,
  sampleLimit = 500,
): string[] {
  if (!collection?.features?.length) return [];
  const fields: string[] = [];
  const seen = new Set<string>();
  const limit = Math.min(collection.features.length, sampleLimit);
  for (let i = 0; i < limit; i += 1) {
    const props = collection.features[i]?.properties;
    if (!props || typeof props !== "object") continue;
    for (const key of Object.keys(props)) {
      if (seen.has(key)) continue;
      seen.add(key);
      fields.push(key);
    }
  }
  return fields;
}

/**
 * Filter a GeoJSON FeatureCollection according to scope (all vs selected),
 * drop null/empty geometries, compute padded bounding boxes, apply optional
 * `maxFeatures` cap, and assign collision-free filenames.
 */
export function prepareFeatureExportPlan(
  collection: Pick<FeatureCollection, "features"> | null | undefined,
  options: Pick<
    PerFeatureExportOptions,
    "scope" | "selectedFeatureIds" | "nameField" | "paddingPct" | "pointMinSpanDeg" | "maxFeatures"
  > &
    Partial<Pick<PerFeatureExportOptions, "includeMask" | "includeBboxJson">>,
): PreparedFeatureExportPlan {
  const features = collection?.features ?? [];
  const selectedSet =
    options.scope === "selected"
      ? options.selectedFeatureIds instanceof Set
        ? options.selectedFeatureIds
        : new Set(options.selectedFeatureIds ?? [])
      : null;

  const valid: Array<{
    sourceIndex: number;
    featureId: string | number | null;
    selectionId: string;
    feature: Feature;
    geometry: Geometry;
    properties: Record<string, unknown>;
    featureBounds: FeatureBounds;
    paddedBounds: FeatureBounds;
  }> = [];
  let skippedInvalid = 0;

  for (let sourceIndex = 0; sourceIndex < features.length; sourceIndex += 1) {
    const feature = features[sourceIndex];
    if (!feature) {
      skippedInvalid += 1;
      continue;
    }
    const selectionId = featureSelectionId(feature, sourceIndex);
    if (selectedSet && !selectedSet.has(selectionId)) continue;

    const bounds = computeFeatureBounds(feature.geometry);
    if (!bounds || !feature.geometry) {
      skippedInvalid += 1;
      continue;
    }

    const paddedBounds = computePaddedFeatureBounds(
      bounds,
      options.paddingPct,
      options.pointMinSpanDeg,
    );
    const properties =
      feature.properties && typeof feature.properties === "object"
        ? ({ ...feature.properties } as Record<string, unknown>)
        : {};
    const rawId = feature.id;
    const featureId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

    valid.push({
      sourceIndex,
      featureId,
      selectionId,
      feature,
      geometry: feature.geometry,
      properties,
      featureBounds: bounds,
      paddedBounds,
    });
  }

  const totalInScope = valid.length;
  const maxCap =
    typeof options.maxFeatures === "number" &&
    Number.isFinite(options.maxFeatures) &&
    options.maxFeatures > 0
      ? Math.floor(options.maxFeatures)
      : null;
  const limited = maxCap !== null && valid.length > maxCap ? valid.slice(0, maxCap) : valid;
  const truncated = valid.length - limited.length;
  const stems = assignFeatureFileStems(limited, options.nameField, features.length, {
    includeMask: options.includeMask ?? true,
    includeBboxJson: options.includeBboxJson ?? true,
  });

  const items: PreparedFeatureExportItem[] = limited.map((entry, index) => ({
    index,
    sourceIndex: entry.sourceIndex,
    featureId: entry.featureId,
    selectionId: entry.selectionId,
    baseName: stems[index],
    feature: entry.feature,
    geometry: entry.geometry,
    properties: entry.properties,
    featureBounds: entry.featureBounds,
    paddedBounds: entry.paddedBounds,
  }));

  return {
    items,
    totalInScope,
    skippedInvalid,
    truncated,
  };
}

/**
 * Compute the centered viewport crop rectangle and matching `fitBounds` padding
 * for an output chip of `outputWidth x outputHeight`.
 */
export function computeViewportCropFrame(
  viewportWidth: number,
  viewportHeight: number,
  outputWidth: number,
  outputHeight: number,
): ViewportCropFrame {
  const aspect = outputWidth / Math.max(1, outputHeight);
  return atlasViewportFrame(viewportWidth, viewportHeight, aspect);
}

/**
 * Project a WGS 84 coordinate into output chip pixel coordinates `[0, outputWidth] x [0, outputHeight]`.
 */
export function projectToChipPixel(
  lngLat: [number, number],
  project: (lngLat: [number, number]) => { x: number; y: number },
  crop: ViewportCropRect,
  outputWidth: number,
  outputHeight: number,
): { x: number; y: number } | null {
  const cropW = crop.right - crop.left;
  const cropH = crop.bottom - crop.top;
  if (!(cropW > 0) || !(cropH > 0)) return null;
  let pt: { x: number; y: number };
  try {
    pt = project(lngLat);
  } catch {
    return null;
  }
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return {
    x: ((pt.x - crop.left) / cropW) * outputWidth,
    y: ((pt.y - crop.top) / cropH) * outputHeight,
  };
}

/**
 * Rasterize a GeoJSON geometry onto a 2D canvas context on the output chip pixel grid.
 *
 * - Polygons / MultiPolygons fill with `"evenodd"` so interior holes remain unmasked.
 * - LineStrings / MultiLineStrings stroke with round caps and joins.
 * - Points / MultiPoints draw filled circles.
 * - GeometryCollections render all child geometries recursively.
 */
export function drawGeometryMask(
  ctx: MaskCanvasContext,
  geometry: Geometry,
  projectToPixel: (lngLat: [number, number]) => { x: number; y: number } | null,
  width: number,
  height: number,
  options: DrawGeometryMaskOptions = {},
): void {
  const background = options.background === undefined ? "#000000" : options.background;
  const foreground = options.foreground ?? "#ffffff";
  const minDim = Math.max(1, Math.min(width, height));
  const lineWidth = options.lineWidth ?? Math.max(2, Math.round(minDim * 0.015));
  const pointRadius = options.pointRadius ?? Math.max(4, Math.round(minDim * 0.025));

  ctx.save();
  if (background !== null) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.clearRect(0, 0, width, height);
  }

  ctx.fillStyle = foreground;
  ctx.strokeStyle = foreground;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const drawSingle = (geom: Geometry): void => {
    switch (geom.type) {
      case "Polygon":
        drawPolygons([geom.coordinates]);
        break;
      case "MultiPolygon":
        drawPolygons(geom.coordinates);
        break;
      case "LineString":
        drawLines([geom.coordinates]);
        break;
      case "MultiLineString":
        drawLines(geom.coordinates);
        break;
      case "Point":
        drawPoints([geom.coordinates]);
        break;
      case "MultiPoint":
        drawPoints(geom.coordinates);
        break;
      case "GeometryCollection":
        for (const child of geom.geometries) {
          if (child) drawSingle(child);
        }
        break;
    }
  };

  const drawPolygons = (polygons: Position[][][]): void => {
    ctx.beginPath();
    let anyRing = false;
    for (const polygon of polygons) {
      for (const ring of polygon) {
        let started = false;
        for (const pos of ring) {
          if (pos.length < 2 || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
          const pt = projectToPixel([pos[0], pos[1]]);
          if (!pt) continue;
          if (started) ctx.lineTo(pt.x, pt.y);
          else ctx.moveTo(pt.x, pt.y);
          started = true;
        }
        if (started) {
          ctx.closePath();
          anyRing = true;
        }
      }
    }
    if (anyRing) ctx.fill("evenodd");
  };

  const drawLines = (lines: Position[][]): void => {
    ctx.beginPath();
    let anySegment = false;
    for (const line of lines) {
      let started = false;
      let count = 0;
      for (const pos of line) {
        if (pos.length < 2 || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
        const pt = projectToPixel([pos[0], pos[1]]);
        if (!pt) continue;
        if (started) ctx.lineTo(pt.x, pt.y);
        else ctx.moveTo(pt.x, pt.y);
        started = true;
        count += 1;
      }
      if (count >= 2) anySegment = true;
    }
    if (anySegment) ctx.stroke();
  };

  const drawPoints = (points: Position[]): void => {
    for (const pos of points) {
      if (pos.length < 2 || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
      const pt = projectToPixel([pos[0], pos[1]]);
      if (!pt) continue;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pointRadius, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  drawSingle(geometry);
  ctx.restore();
}

/**
 * Crop a full-viewport captured canvas into an output chip canvas of exact
 * `outputWidth x outputHeight` pixels.
 */
export function cropCanvasToChip(
  source: HTMLCanvasElement,
  crop: ViewportCropRect,
  viewportWidth: number,
  viewportHeight: number,
  outputWidth: number,
  outputHeight: number,
): HTMLCanvasElement {
  const safeVw = Math.max(1, viewportWidth);
  const safeVh = Math.max(1, viewportHeight);
  const scaleX = source.width / safeVw;
  const scaleY = source.height / safeVh;
  const sx = Math.max(0, Math.min(source.width, crop.left * scaleX));
  const sy = Math.max(0, Math.min(source.height, crop.top * scaleY));
  const sw = Math.max(1, Math.min(source.width - sx, (crop.right - crop.left) * scaleX));
  const sh = Math.max(1, Math.min(source.height - sy, (crop.bottom - crop.top) * scaleY));

  const out = document.createElement("canvas");
  out.width = outputWidth;
  out.height = outputHeight;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("Could not acquire a 2D canvas context for feature chip crop");
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, outputWidth, outputHeight);
  return out;
}

/**
 * Render the feature mask canvas in either `"binary"` (white foreground on black
 * background) or `"cutout"` (cropped map image masked to the feature with a
 * transparent background).
 */
export function renderFeatureMaskCanvas(
  geometry: Geometry,
  projectToPixel: (lngLat: [number, number]) => { x: number; y: number } | null,
  width: number,
  height: number,
  mode: FeatureMaskMode,
  chipCanvas?: HTMLCanvasElement,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not acquire a 2D canvas context for feature mask");

  if (mode === "cutout" && chipCanvas) {
    drawGeometryMask(ctx, geometry, projectToPixel, width, height, {
      background: null,
      foreground: "#ffffff",
    });
    ctx.save();
    ctx.globalCompositeOperation = "source-in";
    ctx.drawImage(chipCanvas, 0, 0, width, height);
    ctx.restore();
    return canvas;
  }

  drawGeometryMask(ctx, geometry, projectToPixel, width, height, {
    background: "#000000",
    foreground: "#ffffff",
  });
  return canvas;
}

/**
 * Build the compact per-feature bbox metadata object (`<name>_bbox.json`).
 */
export function buildFeatureBboxMetadata(args: {
  item: PreparedFeatureExportItem;
  chipBounds: FeatureBounds;
  width: number;
  height: number;
  includeMask: boolean;
}): FeatureBboxMetadata {
  const { item, chipBounds, width, height, includeMask } = args;
  return {
    name: item.baseName,
    featureId: item.featureId,
    featureIndex: item.sourceIndex,
    geometryType: item.geometry.type,
    crs: "EPSG:4326",
    bbox: normalizeWgs84Bbox(chipBounds),
    featureBbox: normalizeWgs84Bbox(item.featureBounds),
    width,
    height,
    imageFile: `${item.baseName}.png`,
    maskFile: includeMask ? `${item.baseName}_mask.png` : null,
    properties: item.properties,
  };
}

/**
 * Build the top-level `manifest.json` describing every exported feature chip.
 */
export function buildPerFeatureExportManifest(args: {
  layerId: string;
  layerName: string;
  width: number;
  height: number;
  paddingPct: number;
  maskMode: FeatureMaskMode | null;
  totalFeatures: number;
  skippedCount: number;
  items: PerFeatureManifestItem[];
  generatedAt?: string;
}): PerFeatureExportManifest {
  return {
    version: 1,
    generatedAt: args.generatedAt ?? new Date().toISOString(),
    layerId: args.layerId,
    layerName: args.layerName,
    crs: "EPSG:4326",
    width: args.width,
    height: args.height,
    paddingPct: args.paddingPct,
    maskMode: args.maskMode,
    totalFeatures: args.totalFeatures,
    exportedCount: args.items.length,
    skippedCount: args.skippedCount,
    items: args.items,
  };
}

function buildPerFeatureZipEntries(
  chips: ReadonlyArray<PackagedFeatureChip>,
  manifest: PerFeatureExportManifest,
): Zippable {
  const entries: Zippable = {};
  const seenKeys = new Set<string>();
  const addEntry = (filename: string, data: Zippable[string]): void => {
    const key = filenameCollisionKey(filename);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate ZIP entry filename: ${filename}`);
    }
    seenKeys.add(key);
    entries[filename] = data;
  };

  for (const chip of chips) {
    addEntry(`${chip.baseName}.png`, [chip.imagePng, { level: 0 }]);
    if (chip.maskPng) {
      addEntry(`${chip.baseName}_mask.png`, [chip.maskPng, { level: 0 }]);
    }
    if (chip.includeBboxJson) {
      addEntry(`${chip.baseName}_bbox.json`, [
        strToU8(`${JSON.stringify(chip.metadata, null, 2)}\n`),
        { level: 6 },
      ]);
    }
  }
  addEntry("manifest.json", [strToU8(`${JSON.stringify(manifest, null, 2)}\n`), { level: 6 }]);
  return entries;
}

/**
 * Package all rendered feature chips and `manifest.json` into a single ZIP archive
 * synchronously. PNG files are stored without re-compression (`level: 0`) for speed;
 * JSON files use standard deflate compression. Throws if any two entries collide
 * case-insensitively so an archive can never silently overwrite an entry.
 */
export function packagePerFeatureZip(
  chips: ReadonlyArray<PackagedFeatureChip>,
  manifest: PerFeatureExportManifest,
): Uint8Array {
  return zipSync(buildPerFeatureZipEntries(chips, manifest));
}

/**
 * Asynchronous counterpart to {@link packagePerFeatureZip} using fflate's `zip`
 * so packaging large chip sets does not block the browser UI thread.
 */
export function packagePerFeatureZipAsync(
  chips: ReadonlyArray<PackagedFeatureChip>,
  manifest: PerFeatureExportManifest,
): Promise<Uint8Array> {
  const entries = buildPerFeatureZipEntries(chips, manifest);
  return new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

/**
 * Build a safe default `.zip` filename for a layer's per-feature image archive.
 */
export function buildPerFeatureZipFilename(layerName: string): string {
  const stem = sanitizeFeatureFileStem(layerName) || "layer";
  return `${stem}-feature-images.zip`;
}

/**
 * Persist the generated ZIP archive through the app's native-or-browser save helper.
 */
export async function savePerFeatureExportZip(
  bytes: Uint8Array,
  filename: string,
): Promise<string | null> {
  return saveBinaryFileWithFallback(bytes, {
    defaultName: filename,
    filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
    browserTypes: [{ description: "ZIP Archive", accept: { "application/zip": [".zip"] } }],
    mimeType: "application/zip",
  });
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((value) => resolve(value), "image/png"),
  );
  if (!blob) throw new Error("Failed to encode feature image as PNG");
  return new Uint8Array(await blob.arrayBuffer());
}

async function captureViewportCanvas(engine: MapEngine): Promise<HTMLCanvasElement> {
  const styleMap = engineStyleMap(engine);
  if (styleMap) {
    try {
      styleMap.redraw?.();
    } catch {
      // Proceed with whatever is in the preserved drawing buffer.
    }
    const base = styleMap.getCanvas();
    if (!base.width || !base.height) throw new Error("The map canvas is empty");
    const out = document.createElement("canvas");
    out.width = base.width;
    out.height = base.height;
    const ctx = out.getContext("2d");
    if (!ctx) throw new Error("Could not acquire a 2D canvas context for map capture");
    for (const candidate of styleMap.getContainer().querySelectorAll("canvas")) {
      if (
        candidate.classList.contains("geolibre-effects-canvas") ||
        !isFullViewportMapCanvas(candidate, base)
      ) {
        continue;
      }
      try {
        ctx.drawImage(candidate, 0, 0, out.width, out.height);
      } catch (err) {
        if (candidate === base) throw err;
      }
    }
    return out;
  }

  const bitmap = await createImageBitmap(await engine.captureImage());
  try {
    const out = document.createElement("canvas");
    out.width = bitmap.width;
    out.height = bitmap.height;
    const ctx = out.getContext("2d");
    if (!ctx) throw new Error("Could not acquire a 2D canvas context for map capture");
    ctx.drawImage(bitmap, 0, 0);
    return out;
  } finally {
    bitmap.close();
  }
}

/** Unprojected geographic points of a north-up viewport crop rectangle. */
export interface ViewportCropCorners {
  topLeft: [number, number] | null;
  topRight: [number, number] | null;
  bottomRight: [number, number] | null;
  bottomLeft: [number, number] | null;
  center?: [number, number] | null;
}

/**
 * Derive `[west, south, east, north]` bounds from a north-up viewport crop's
 * ordered corners without flipping wide (> 180 deg) viewports onto their
 * complementary interval. Preserves genuine antimeridian crossings (both
 * unwrapped and wrapped) and collapses full-world (>= 360 deg) crops to
 * `[-180, south, 180, north]`.
 */
export function computeViewportCropBounds(corners: ViewportCropCorners): FeatureBounds | null {
  const valid = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft].filter(
    (pt): pt is [number, number] => pt !== null && Number.isFinite(pt[0]) && Number.isFinite(pt[1]),
  );
  if (valid.length < 2) return null;

  const leftPts = [corners.topLeft, corners.bottomLeft].filter(
    (pt): pt is [number, number] => pt !== null && Number.isFinite(pt[0]) && Number.isFinite(pt[1]),
  );
  const rightPts = [corners.topRight, corners.bottomRight].filter(
    (pt): pt is [number, number] => pt !== null && Number.isFinite(pt[0]) && Number.isFinite(pt[1]),
  );
  if (leftPts.length === 0 || rightPts.length === 0) return null;

  const south = Math.min(...valid.map((pt) => pt[1]));
  const north = Math.max(...valid.map((pt) => pt[1]));
  const westRaw = Math.min(...leftPts.map((pt) => pt[0]));
  const eastRaw = Math.max(...rightPts.map((pt) => pt[0]));

  if (eastRaw - westRaw >= 360) {
    return [-180, south, 180, north];
  }
  if (eastRaw < westRaw) {
    // Wrapped antimeridian crossing (e.g. west = 179.3, east = -179.3).
    return [westRaw, south, eastRaw + 360, north];
  }

  // Guard against a wrapped engine reporting a > 360 deg full-world crop where
  // left and right wrap past each other (center falls outside [westRaw, eastRaw]).
  const centerLng = corners.center?.[0];
  if (
    centerLng !== undefined &&
    Number.isFinite(centerLng) &&
    westRaw >= -180 &&
    eastRaw <= 180 &&
    (centerLng < westRaw - 1e-6 || centerLng > eastRaw + 1e-6)
  ) {
    return [-180, south, 180, north];
  }

  return [westRaw, south, eastRaw, north];
}

/**
 * Create a live {@link PerFeatureCaptureDriver} backed by a flat {@link MapEngine}.
 * Returns `null` when no flat map engine is available (e.g. before map init or on a globe).
 */
export function createMapEngineCaptureDriver(
  engine: MapEngine | null | undefined,
): PerFeatureCaptureDriver | null {
  if (!engine) return null;
  const camera = atlasCamera(engine);
  if (!camera) return null;
  const styleMap = engineStyleMap(engine);
  const surface = engine.getRenderSurface();

  const project = (lngLat: [number, number]): { x: number; y: number } => {
    if (styleMap) return styleMap.project(lngLat);
    if (surface) return surface.project(lngLat);
    throw new Error("Map projection is unavailable");
  };

  return {
    readView: () => engine.readView(),
    restoreView: async (view) => {
      await engine.applyView(view);
    },
    getViewportSize: () => ({
      width: camera.canvas.clientWidth || camera.canvas.width / camera.pixelRatio,
      height: camera.canvas.clientHeight || camera.canvas.height / camera.pixelRatio,
    }),
    fitBounds: async (bounds, padding) => {
      if (styleMap) {
        const [w, s, e, n] = bounds;
        // Pin bearing and pitch to 0 so exported chips are always north-up and
        // nadir (matching the engineCamera branch); restoreView puts the user's
        // original orientation back in finally.
        styleMap.fitBounds(
          [
            [w, s],
            [e, n],
          ],
          { animate: false, padding, bearing: 0, pitch: 0 },
        );
        return;
      }
      await camera.fit(bounds, padding);
    },
    settle: () => camera.settle(),
    captureChip: async ({
      item,
      crop,
      viewportWidth,
      viewportHeight,
      outputWidth,
      outputHeight,
      includeMask,
      maskMode,
    }) => {
      const fullCanvas = await captureViewportCanvas(engine);
      const chipCanvas = cropCanvasToChip(
        fullCanvas,
        crop,
        viewportWidth,
        viewportHeight,
        outputWidth,
        outputHeight,
      );
      const imagePng = await canvasToPngBytes(chipCanvas);

      let maskPng: Uint8Array | null = null;
      if (includeMask) {
        const maskCanvas = renderFeatureMaskCanvas(
          item.geometry,
          (lngLat) => projectToChipPixel(lngLat, project, crop, outputWidth, outputHeight),
          outputWidth,
          outputHeight,
          maskMode,
          chipCanvas,
        );
        maskPng = await canvasToPngBytes(maskCanvas);
      }

      const chipBounds =
        computeViewportCropBounds({
          topLeft: camera.unproject(crop.left, crop.top),
          topRight: camera.unproject(crop.right, crop.top),
          bottomRight: camera.unproject(crop.right, crop.bottom),
          bottomLeft: camera.unproject(crop.left, crop.bottom),
          center: camera.unproject((crop.left + crop.right) / 2, (crop.top + crop.bottom) / 2),
        }) ?? item.paddedBounds;

      return { imagePng, maskPng, chipBounds };
    },
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Per-feature image export cancelled", "AbortError");
  }
}

/**
 * Drive the map camera feature-by-feature, capture cropped chip PNGs, optional
 * masks and bbox JSON files, package everything into a ZIP archive, and always
 * restore the user's original map camera (center, zoom, bearing, pitch).
 */
export async function exportPerFeatureImages(args: {
  driver: PerFeatureCaptureDriver;
  layer: Pick<GeoLibreLayer, "id" | "name">;
  collection: Pick<FeatureCollection, "features">;
  options: PerFeatureExportOptions;
  callbacks?: PerFeatureExportCallbacks;
}): Promise<PerFeatureExportResult> {
  const { driver, layer, collection, options, callbacks } = args;
  const { onProgress, onBeforeSave, shouldRestoreView, signal, now } = callbacks ?? {};

  const width = clampChipDimension(options.width);
  const height = clampChipDimension(options.height);
  const paddingPct = Number.isFinite(options.paddingPct)
    ? Math.max(0, Math.min(MAX_PADDING_PCT, options.paddingPct))
    : DEFAULT_PADDING_PCT;
  const maskMode: FeatureMaskMode = options.maskMode ?? "binary";

  const plan = prepareFeatureExportPlan(collection, {
    scope: options.scope,
    selectedFeatureIds: options.selectedFeatureIds,
    nameField: options.nameField,
    paddingPct,
    pointMinSpanDeg: options.pointMinSpanDeg,
    maxFeatures: options.maxFeatures,
    includeMask: options.includeMask,
    includeBboxJson: options.includeBboxJson,
  });

  if (plan.items.length === 0) {
    throw new Error("No valid features available to export");
  }

  throwIfAborted(signal);
  const initialView = driver.readView();
  const chips: PackagedFeatureChip[] = [];
  const manifestItems: PerFeatureManifestItem[] = [];

  try {
    for (let i = 0; i < plan.items.length; i += 1) {
      throwIfAborted(signal);
      const item = plan.items[i];
      onProgress?.(i + 1, plan.items.length, item.baseName);

      const { width: viewportWidth, height: viewportHeight } = driver.getViewportSize();
      const frame = computeViewportCropFrame(viewportWidth, viewportHeight, width, height);

      await driver.fitBounds(item.paddedBounds, frame.padding);
      throwIfAborted(signal);
      await driver.settle();
      throwIfAborted(signal);

      const captured = await driver.captureChip({
        item,
        crop: frame.crop,
        viewportWidth,
        viewportHeight,
        outputWidth: width,
        outputHeight: height,
        includeMask: options.includeMask,
        maskMode,
      });
      throwIfAborted(signal);

      const metadata = buildFeatureBboxMetadata({
        item,
        chipBounds: captured.chipBounds,
        width,
        height,
        includeMask: options.includeMask,
      });

      chips.push({
        baseName: item.baseName,
        imagePng: captured.imagePng,
        maskPng: options.includeMask ? captured.maskPng : null,
        metadata,
        includeBboxJson: options.includeBboxJson,
      });

      manifestItems.push({
        ...metadata,
        bboxFile: options.includeBboxJson ? `${item.baseName}_bbox.json` : null,
      });
    }
  } finally {
    if (!shouldRestoreView || shouldRestoreView()) {
      try {
        await driver.restoreView(initialView);
      } catch (restoreError) {
        // Log restore failures without masking an export error or cancellation.
        console.error("Failed to restore map view after per-feature export", restoreError);
      }
    }
  }

  throwIfAborted(signal);

  const manifest = buildPerFeatureExportManifest({
    layerId: layer.id,
    layerName: layer.name,
    width,
    height,
    paddingPct,
    maskMode: options.includeMask ? maskMode : null,
    totalFeatures: plan.totalInScope,
    skippedCount: plan.skippedInvalid,
    items: manifestItems,
    generatedAt: now?.(),
  });

  onBeforeSave?.();
  const zipBytes = await packagePerFeatureZipAsync(chips, manifest);
  throwIfAborted(signal);

  return {
    zipBytes,
    manifest,
    filename: buildPerFeatureZipFilename(layer.name),
  };
}
