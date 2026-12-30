import {
  currentEditorIdentity,
  editorTrackingFieldNames,
  isMaintainedEditorTrackingField,
  materializeLayerGeoJson,
  stampFeaturePropertiesEditorTracking,
  styleValue,
  coerceToFieldType,
  type AttributeFieldType,
  type GeoLibreLayer,
  type LayerStyle,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  coerceComputedValue,
  compileExpression,
  type CalcOutputType,
} from "./attribute-expression";
import { formatAttributeValue } from "./vector-csv";

/**
 * Per-layer attribute-table column settings, persisted under
 * `layer.metadata.columnSettings` so they survive save/reload. Only view-level
 * concerns live here (visibility and order); rename and delete are destructive
 * and rewrite the underlying GeoJSON properties instead.
 */
export interface ColumnSettings {
  /** Property keys hidden from the table (view-only, non-destructive). */
  hidden?: string[];
  /** Explicit display order of property keys; unknown keys append after. */
  order?: string[];
}

export type ColumnMoveDirection = "left" | "right";

/** Data type chosen when creating a new attribute field. */
/** Type chosen for a new column; declared on the layer as {@link GeoLibreLayer.fieldTypes}. */
export type NewColumnType = AttributeFieldType;

const COLUMN_SETTINGS_KEY = "columnSettings";

// Style fields that hold a literal property name a destructive rename/delete
// must keep in sync. Free-form expression fields (vectorStyleExpression,
// extrusion*Expression) are intentionally left untouched — rewriting arbitrary
// MapLibre expressions is out of scope.
const STYLE_FIELD_KEYS = [
  "vectorStyleProperty",
  "extrusionHeightProperty",
  "extrusionBaseProperty",
] as const satisfies ReadonlyArray<keyof LayerStyle>;

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

/** Read the layer's column settings, tolerating missing/malformed metadata. */
export function getColumnSettings(layer?: GeoLibreLayer | null): ColumnSettings {
  const raw = layer?.metadata?.[COLUMN_SETTINGS_KEY];
  if (!raw || typeof raw !== "object") return {};
  const settings = raw as ColumnSettings;
  return {
    hidden: stringArray(settings.hidden),
    order: stringArray(settings.order),
  };
}

/** Drop empty fields so a no-op settings object isn't persisted. */
function normalizeSettings(settings: ColumnSettings): ColumnSettings | null {
  const hidden = settings.hidden?.length ? settings.hidden : undefined;
  const order = settings.order?.length ? settings.order : undefined;
  if (!hidden && !order) return null;
  return {
    ...(hidden ? { hidden } : {}),
    ...(order ? { order } : {}),
  };
}

/**
 * Build a full metadata object carrying the next column settings, ready to pass
 * to `updateLayer` (which replaces metadata wholesale). Removes the key when the
 * settings are empty.
 */
function metadataWithSettings(layer: GeoLibreLayer, next: ColumnSettings): Record<string, unknown> {
  const metadata = { ...(layer.metadata ?? {}) };
  const normalized = normalizeSettings(next);
  if (normalized) metadata[COLUMN_SETTINGS_KEY] = normalized;
  else delete metadata[COLUMN_SETTINGS_KEY];
  return metadata;
}

/**
 * Full display order of all discovered columns: settings.order first (filtered
 * to columns that still exist), then any newly-discovered columns in their
 * discovery order. Includes hidden columns.
 */
export function orderColumns(discovered: string[], settings: ColumnSettings): string[] {
  const known = new Set(discovered);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const key of settings.order ?? []) {
    if (known.has(key) && !seen.has(key)) {
      result.push(key);
      seen.add(key);
    }
  }
  for (const key of discovered) {
    if (!seen.has(key)) {
      result.push(key);
      seen.add(key);
    }
  }
  return result;
}

/** Ordered columns with hidden ones removed — what the table renders. */
export function visibleColumns(discovered: string[], settings: ColumnSettings): string[] {
  const hidden = new Set(settings.hidden ?? []);
  return orderColumns(discovered, settings).filter((key) => !hidden.has(key));
}

/** Ordered columns that are currently hidden. */
export function hiddenColumns(discovered: string[], settings: ColumnSettings): string[] {
  const hidden = new Set(settings.hidden ?? []);
  return orderColumns(discovered, settings).filter((key) => hidden.has(key));
}

// NOTE: renameFieldInGeojson/deleteFieldInGeojson/addFieldInGeojson rewrite every
// feature's property object synchronously on the main thread. This is fine for
// typical in-browser GeoJSON sizes but will visibly jank on very large layers
// (tens of thousands of features); chunking or a worker would be needed if that
// becomes a real workflow. Kept synchronous deliberately — these run on a
// user-initiated one-off action, not in a hot path.
function renameFieldInGeojson(
  geojson: FeatureCollection,
  oldKey: string,
  newKey: string,
): FeatureCollection {
  return {
    ...geojson,
    features: geojson.features.map((feature) => {
      const properties = feature.properties;
      if (!properties || !(oldKey in properties)) return feature;
      // Rebuild to keep the renamed key in its original position.
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(properties)) {
        next[key === oldKey ? newKey : key] = value;
      }
      return { ...feature, properties: next };
    }),
  };
}

function deleteFieldInGeojson(geojson: FeatureCollection, key: string): FeatureCollection {
  return {
    ...geojson,
    features: geojson.features.map((feature) => {
      const properties = feature.properties;
      if (!properties || !(key in properties)) return feature;
      const { [key]: _removed, ...rest } = properties;
      return { ...feature, properties: rest };
    }),
  };
}

function addFieldInGeojson(
  geojson: FeatureCollection,
  key: string,
  value: unknown,
): FeatureCollection {
  return {
    ...geojson,
    features: geojson.features.map((feature) => ({
      ...feature,
      // Append the new key last so it is discovered (and thus rendered) at the
      // end of the table. A feature with null properties gains a fresh object.
      properties: { ...(feature.properties ?? {}), [key]: value },
    })),
  };
}

/**
 * Coerce the raw default-value string into the value seeded into every feature.
 * An empty string means "no default" → null, which mirrors how GIS tools leave
 * a freshly added field unset. A non-null default also lets the inline cell
 * editor infer the field's type (see parseAttributeDraft in AttributeTable).
 */
function defaultValueForType(type: NewColumnType, raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (type === "text") return trimmed;
  // A default the type cannot hold becomes null rather than text in a typed column.
  const result = coerceToFieldType(trimmed, type);
  return result.ok ? result.value : null;
}

/** `fieldTypes` with one name set, moved or removed; the input when nothing changes. */
function withFieldType(
  fieldTypes: GeoLibreLayer["fieldTypes"],
  key: string,
  type: AttributeFieldType | null,
): GeoLibreLayer["fieldTypes"] {
  if (type === null) {
    if (!fieldTypes || !Object.hasOwn(fieldTypes, key)) return fieldTypes;
    const { [key]: _removed, ...rest } = fieldTypes;
    return Object.keys(rest).length > 0 ? rest : undefined;
  }
  if (fieldTypes?.[key] === type) return fieldTypes;
  return { ...fieldTypes, [key]: type };
}

function moveFieldTypeKey(
  fieldTypes: GeoLibreLayer["fieldTypes"],
  oldKey: string,
  newKey: string | null,
): GeoLibreLayer["fieldTypes"] {
  if (!fieldTypes || !Object.hasOwn(fieldTypes, oldKey)) return fieldTypes;
  const type = fieldTypes[oldKey];
  const removed = withFieldType(fieldTypes, oldKey, null);
  return newKey === null ? removed : { ...removed, [newKey]: type };
}

function renameFieldInStyle(style: LayerStyle, oldKey: string, newKey: string): LayerStyle {
  let next = style;
  for (const key of STYLE_FIELD_KEYS) {
    if (styleValue(style, key) === oldKey) next = { ...next, [key]: newKey };
  }
  return next;
}

function clearFieldInStyle(style: LayerStyle, key: string): LayerStyle {
  let next = style;
  for (const styleKey of STYLE_FIELD_KEYS) {
    // Reset to "" rather than the shared default so a deleted field does not
    // silently re-point styling at some other (possibly absent) property.
    if (styleValue(style, styleKey) === key) next = { ...next, [styleKey]: "" };
  }
  return next;
}

function renameKeyInSettings(
  settings: ColumnSettings,
  oldKey: string,
  newKey: string,
): ColumnSettings {
  return {
    hidden: settings.hidden?.map((key) => (key === oldKey ? newKey : key)),
    order: settings.order?.map((key) => (key === oldKey ? newKey : key)),
  };
}

function removeKeyFromSettings(settings: ColumnSettings, key: string): ColumnSettings {
  return {
    hidden: settings.hidden?.filter((entry) => entry !== key),
    order: settings.order?.filter((entry) => entry !== key),
  };
}

/**
 * Append a key to settings.order so a new column lands at the end of an explicit
 * ordering. When no explicit order exists, return the settings untouched and let
 * discovery order place the (last-added) key last on its own.
 */
function appendKeyToOrder(settings: ColumnSettings, key: string): ColumnSettings {
  if (!settings.order?.length) return settings;
  return { ...settings, order: [...settings.order, key] };
}

/**
 * Add a new attribute field, seeding every feature with a type-appropriate
 * default value. Returns null (no-op) when the name is empty, collides with an
 * existing column, when the layer has no in-store GeoJSON, or when it has no
 * features. A field is only discoverable through feature property keys, so on a
 * zero-row layer the column would never appear (and the collision guard would
 * never trip, letting the same name be added repeatedly) — reject it instead.
 */
export function addColumn(
  layer: GeoLibreLayer,
  discovered: string[],
  rawName: string,
  type: NewColumnType,
  rawDefault: string,
): Partial<GeoLibreLayer> | null {
  const name = rawName.trim();
  const sourceGeojson = materializeLayerGeoJson(layer);
  if (!sourceGeojson || sourceGeojson.features.length === 0 || !name) {
    return null;
  }
  if (discovered.includes(name)) return null; // would clobber another column
  const value = defaultValueForType(type, rawDefault);
  const settings = getColumnSettings(layer);
  return {
    geojson: addFieldInGeojson(sourceGeojson, name, value),
    metadata: metadataWithSettings(layer, appendKeyToOrder(settings, name)),
    // The chosen type is declared so later edits are coerced and validated to it.
    fieldTypes: withFieldType(layer.fieldTypes, name, type),
  };
}

/** The id the attribute table uses for a feature: its own id, else its index. */
function featureKey(feature: FeatureCollection["features"][number], index: number): string {
  return String(feature.id ?? index);
}

/** Outcome of a field calculation: a layer patch plus per-run statistics. */
export interface FieldCalculationResult {
  patch: Partial<GeoLibreLayer>;
  /** How many features had the expression evaluated against them. */
  evaluated: number;
  /** How many of those threw at runtime and were written as null instead. */
  errors: number;
}

/**
 * Compute a field's values from a JavaScript expression and return a layer patch
 * that writes them into the GeoJSON. The target is either an existing field or a
 * new one (`createField: true`), and values can be limited to a subset of
 * features (`targetFeatureIds`) — e.g. only the selected row.
 *
 * A SyntaxError from the expression compiler is returned as a string in
 * `{ error }` so the caller can surface it without mutating the layer. Features
 * whose expression throws at runtime keep a null value and are counted in
 * `errors`. When creating a field while scoped to a subset, out-of-scope
 * features still receive the field (as null) so the column is consistent.
 *
 * Returns null (no-op) when the layer has no in-store GeoJSON or no features,
 * when a new field's name is empty or collides, or when an existing target is
 * absent.
 */
export function calculateField(
  layer: GeoLibreLayer,
  discovered: string[],
  rawTargetName: string,
  createField: boolean,
  expression: string,
  outputType: CalcOutputType,
  targetFeatureIds?: ReadonlySet<string>,
): FieldCalculationResult | { error: string } | null {
  const sourceGeojson = materializeLayerGeoJson(layer);
  if (!sourceGeojson || sourceGeojson.features.length === 0) return null;

  const target = rawTargetName.trim();
  if (!target) return null;
  if (createField && discovered.includes(target)) return null; // would clobber
  if (!createField && !discovered.includes(target)) return null; // nothing to set
  // A maintained tracking column is written by the app, not by the user: a
  // calculated value would be overwritten by the next edit's stamp, and the
  // column would stop meaning what its name says. The UI already hides these
  // from the target picker; this is the guard for a hand-typed new-field name.
  if (isMaintainedEditorTrackingField(target, layer.editorTracking)) return null;

  let compiled;
  try {
    compiled = compileExpression(expression, discovered);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Invalid expression.",
    };
  }

  // A declared field type wins over "auto" so a calculation cannot write text
  // into an integer or date column. An explicit output type is what the user
  // asked for; it is declared on a new field, on an existing one when it is
  // a type the data cannot express by itself (integer, date), and on a field
  // that already carries a declaration, so the declaration never contradicts
  // the values just written.
  const declaredType = layer.fieldTypes?.[target];
  const effectiveOutput: CalcOutputType =
    outputType === "auto" && declaredType ? declaredType : outputType;
  const declareType =
    effectiveOutput !== "auto" &&
    (createField ||
      declaredType !== undefined ||
      effectiveOutput === "integer" ||
      effectiveOutput === "date")
      ? effectiveOutput
      : null;
  const fieldTypes = declareType
    ? withFieldType(layer.fieldTypes, target, declareType)
    : layer.fieldTypes;

  const scoped = targetFeatureIds ?? null;
  let evaluated = 0;
  let errors = 0;

  // One identity and timestamp for the whole run: a calculation is a single
  // edit, however many features it touches. Gated on the resolved field names
  // rather than `enabled` alone, so a config a hand-edited project or an older
  // client left unusable reads as "not tracked" here exactly as it already does
  // in the attribute table, instead of throwing out of the click that ran this.
  const stampOptions = editorTrackingFieldNames(layer.editorTracking)
    ? {
        config: layer.editorTracking,
        userIdentity: currentEditorIdentity(),
        timestamp: new Date().toISOString(),
      }
    : null;

  const features = sourceGeojson.features.map((feature, index) => {
    const inScope = scoped === null || scoped.has(featureKey(feature, index));
    if (!inScope) {
      // Out-of-scope feature on a new field: seed null so the column exists for
      // every feature. An existing field is left exactly as it was. Seeding a
      // null is not an edit to that feature's attributes, so it is not stamped.
      if (!createField) return feature;
      return {
        ...feature,
        properties: { ...(feature.properties ?? {}), [target]: null },
      };
    }

    const props = (feature.properties ?? {}) as Record<string, unknown>;
    let value: unknown;
    try {
      value = coerceComputedValue(
        compiled.evaluate(props, index, feature.geometry),
        effectiveOutput,
      );
      evaluated += 1;
    } catch {
      value = null;
      evaluated += 1;
      errors += 1;
    }
    const properties = { ...props, [target]: value };
    return {
      ...feature,
      properties: stampOptions
        ? stampFeaturePropertiesEditorTracking(properties, "update", stampOptions)
        : properties,
    };
  });

  const geojson: FeatureCollection = { ...sourceGeojson, features };
  const settings = getColumnSettings(layer);
  const patch: Partial<GeoLibreLayer> = createField
    ? {
        geojson,
        metadata: metadataWithSettings(layer, appendKeyToOrder(settings, target)),
      }
    : { geojson };
  if (fieldTypes !== layer.fieldTypes) patch.fieldTypes = fieldTypes;

  return { patch, evaluated, errors };
}

/**
 * Moves a field's hidden/excluded flag to its new name, or drops it.
 *
 * `fieldVisibility` is keyed by field name, so a rename that left the entry
 * behind would let an excluded field reach every export under its new name
 * until the user excluded it again.
 *
 * @param fieldVisibility The layer's current per-field visibility map.
 * @param oldKey The field being renamed or deleted.
 * @param newKey The field's new name, or `null` when the field is deleted.
 * @returns The updated map, or the input itself when it has no entry for `oldKey`.
 */
function moveFieldVisibilityKey(
  fieldVisibility: GeoLibreLayer["fieldVisibility"],
  oldKey: string,
  newKey: string | null,
): GeoLibreLayer["fieldVisibility"] {
  if (!fieldVisibility || !Object.hasOwn(fieldVisibility, oldKey)) return fieldVisibility;
  const { [oldKey]: visibility, ...rest } = fieldVisibility;
  return newKey === null ? rest : { ...rest, [newKey]: visibility };
}

/**
 * Destructive rename of a property key across every feature, keeping styling and
 * column settings in sync. Returns null (no-op) when the new name is empty,
 * unchanged, or collides with an existing column, or when the layer has no
 * in-store GeoJSON.
 */
export function renameColumn(
  layer: GeoLibreLayer,
  discovered: string[],
  oldKey: string,
  rawNewKey: string,
): Partial<GeoLibreLayer> | null {
  const newKey = rawNewKey.trim();
  const sourceGeojson = materializeLayerGeoJson(layer);
  if (!sourceGeojson || !newKey || newKey === oldKey) return null;
  if (!discovered.includes(oldKey)) return null; // nothing to rename
  if (discovered.includes(newKey)) return null; // would clobber another column
  // Renaming a maintained tracking column detaches the data from the config
  // that names it: the next stamp recreates the configured name and the renamed
  // copy is orphaned. Rename it in the layer's Editor Tracking settings, which
  // is what the attribute table's disabled menu item points at.
  if (isMaintainedEditorTrackingField(oldKey, layer.editorTracking)) return null;
  const settings = getColumnSettings(layer);
  const fieldVisibility = moveFieldVisibilityKey(layer.fieldVisibility, oldKey, newKey);
  const fieldTypes = moveFieldTypeKey(layer.fieldTypes, oldKey, newKey);
  return {
    geojson: renameFieldInGeojson(sourceGeojson, oldKey, newKey),
    style: renameFieldInStyle(layer.style, oldKey, newKey),
    metadata: metadataWithSettings(layer, renameKeyInSettings(settings, oldKey, newKey)),
    ...(fieldVisibility !== layer.fieldVisibility ? { fieldVisibility } : {}),
    ...(fieldTypes !== layer.fieldTypes ? { fieldTypes } : {}),
  };
}

/** Destructive removal of a property key from every feature. */
export function deleteColumn(layer: GeoLibreLayer, key: string): Partial<GeoLibreLayer> | null {
  const sourceGeojson = materializeLayerGeoJson(layer);
  if (!sourceGeojson) return null;
  // Mirror renameColumn's guard: a key absent from every feature is a no-op, so
  // don't return a patch that would touch style/settings without changing data.
  const keyExists = sourceGeojson.features.some(
    (feature) => feature.properties != null && key in feature.properties,
  );
  if (!keyExists) return null;
  // Same reason as renameColumn: the next stamp would recreate the column the
  // config names, so deleting it here only discards the history it held.
  if (isMaintainedEditorTrackingField(key, layer.editorTracking)) return null;
  const settings = getColumnSettings(layer);
  const fieldVisibility = moveFieldVisibilityKey(layer.fieldVisibility, key, null);
  const fieldTypes = moveFieldTypeKey(layer.fieldTypes, key, null);
  return {
    geojson: deleteFieldInGeojson(sourceGeojson, key),
    style: clearFieldInStyle(layer.style, key),
    metadata: metadataWithSettings(layer, removeKeyFromSettings(settings, key)),
    ...(fieldVisibility !== layer.fieldVisibility ? { fieldVisibility } : {}),
    ...(fieldTypes !== layer.fieldTypes ? { fieldTypes } : {}),
  };
}

/** Toggle a column's visibility (view-only metadata change). */
export function toggleColumnHidden(layer: GeoLibreLayer, key: string): Partial<GeoLibreLayer> {
  const settings = getColumnSettings(layer);
  const hidden = new Set(settings.hidden ?? []);
  if (hidden.has(key)) hidden.delete(key);
  else hidden.add(key);
  return {
    metadata: metadataWithSettings(layer, { ...settings, hidden: [...hidden] }),
  };
}

/** Reveal every hidden column. */
export function showAllColumns(layer: GeoLibreLayer): Partial<GeoLibreLayer> {
  const settings = getColumnSettings(layer);
  return {
    metadata: metadataWithSettings(layer, { ...settings, hidden: [] }),
  };
}

/**
 * Move a column one slot left or right among the visible columns, persisting
 * the new order. No-op at the respective edge.
 */
export function moveColumn(
  layer: GeoLibreLayer,
  discovered: string[],
  key: string,
  direction: ColumnMoveDirection,
): Partial<GeoLibreLayer> | null {
  const settings = getColumnSettings(layer);
  const full = orderColumns(discovered, settings);
  const hidden = new Set(settings.hidden ?? []);
  const visible = full.filter((entry) => !hidden.has(entry));
  const visibleIndex = visible.indexOf(key);
  if (visibleIndex < 0) return null;
  const neighbor = direction === "left" ? visible[visibleIndex - 1] : visible[visibleIndex + 1];
  if (neighbor === undefined) return null;

  const next = [...full];
  const from = next.indexOf(key);
  const to = next.indexOf(neighbor);
  [next[from], next[to]] = [next[to], next[from]];
  return {
    metadata: metadataWithSettings(layer, { ...settings, order: next }),
  };
}

/**
 * The type a column holds, taken from the first feature that has a value for it.
 *
 * An individual cell that is null says nothing about its column, and typing into
 * one used to store a string — so a number column with an empty cell silently
 * became mixed. That reads fine locally but is rejected by anything with a real
 * schema behind it (a PostGIS-backed dataset answers "a value is incompatible
 * with a column's type or constraints"), and it corrupts sorting and styling for
 * plain files too.
 */
export function inferColumnTypes(
  rows: readonly (Record<string, unknown> | null | undefined)[],
): Map<string, string> {
  const types = new Map<string, string>();
  for (const properties of rows) {
    if (!properties) continue;
    for (const [key, value] of Object.entries(properties)) {
      if (value == null || types.has(key)) continue;
      types.set(key, typeof value);
    }
  }
  return types;
}

/**
 * Which of `columns` hold numbers, judged like {@link inferColumnTypes} by each
 * column's first non-null value. It looks only at the given columns and stops
 * each one at its first value, so it stays cheap when the rows are rebuilt on
 * every render (DuckDB query layers); only an all-null column reads every row,
 * and then just that one property.
 */
export function numericColumnSet(
  rows: readonly { properties: Record<string, unknown> }[],
  columns: readonly string[],
): Set<string> {
  const numeric = new Set<string>();
  for (const column of columns) {
    for (const { properties } of rows) {
      const value = properties[column];
      if (value == null) continue;
      if (typeof value === "number") numeric.add(column);
      break;
    }
  }
  return numeric;
}

/**
 * Significant digits kept when a fractional number is shown in the attribute
 * table. A double carries 15–17 significant decimal digits, and only the first
 * 15 always survive a round trip (C's `DBL_DIG`); the digits past that are the
 * binary-to-decimal noise behind `0.1 + 0.2` reading `0.30000000000000004`.
 * Rounding to significant digits rather than to a fixed number of decimals
 * keeps small values such as `0.0000025` visible instead of showing `0`.
 */
const DISPLAY_SIGNIFICANT_DIGITS = 15;

/**
 * From here up, 15 significant digits no longer cover a number's integer part,
 * so it is shown with its integer digits and no fraction (a double this large
 * resolves no finer than about 0.1 anyway) rather than having them rounded off.
 */
const WHOLE_DIGITS_FROM = 10 ** DISPLAY_SIGNIFICANT_DIGITS;

const numberFormatCache = new Map<
  string,
  { integer: Intl.NumberFormat; fraction: Intl.NumberFormat }
>();

function numberFormatsFor(locale: string | undefined) {
  const key = locale ?? "";
  let formats = numberFormatCache.get(key);
  if (!formats) {
    const make = (options: Intl.NumberFormatOptions) => {
      // No thousands separators, as in QGIS: a year (2024), an OBJECTID or a
      // FIPS code stored as a number must not read as 2,024. The locale still
      // picks the decimal separator and digits.
      const withoutGrouping = { ...options, useGrouping: false };
      try {
        return new Intl.NumberFormat(locale, withoutGrouping);
      } catch {
        // An unknown tag (i18next's "cimode", a malformed ?locale=) throws a
        // RangeError; fall back to the runtime's default locale.
        return new Intl.NumberFormat(undefined, withoutGrouping);
      }
    };
    formats = {
      // Integers print every digit, so IDs and counts are never rounded.
      integer: make({ maximumFractionDigits: 0 }),
      fraction: make({ maximumSignificantDigits: DISPLAY_SIGNIFICANT_DIGITS }),
    };
    numberFormatCache.set(key, formats);
  }
  return formats;
}

/**
 * The text the attribute table shows for a cell, or `null` when the value is
 * null or missing so the table can render a distinct NULL marker (an empty
 * string stays an empty string). Finite numbers are rounded for display only,
 * with the active locale's decimal separator and no grouping; every other value
 * reads as {@link formatAttributeValue} writes it. Sorting, filtering, editing
 * and export keep working on the raw value.
 */
export function formatAttributeCellText(value: unknown, locale?: string): string | null {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const formats = numberFormatsFor(locale);
    // `-0` is an integer, and Intl would print its sign.
    const number = value === 0 ? 0 : value;
    const whole = Number.isInteger(number) || Math.abs(number) >= WHOLE_DIGITS_FROM;
    return (whole ? formats.integer : formats.fraction).format(number);
  }
  return formatAttributeValue(value);
}

const DATA_URL_RE = /^data:(?:[\w.+-]+\/[\w.+-]+)?(?:;[\w=.+%-]+)*,/i;

/** Whether `value` is an embedded RFC 2397 `data:<mime>,...` URL blob. */
export function isDataUrl(value: string): boolean {
  return DATA_URL_RE.test(value);
}

function valueMatchesQuery(value: unknown, queryLower: string, seen: WeakSet<object>): boolean {
  if (value == null) return false;
  if (typeof value === "string") {
    if (isDataUrl(value)) return false;
    return value.toLowerCase().includes(queryLower);
  }
  if (typeof value === "bigint") return value.toString().includes(queryLower);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).toLowerCase().includes(queryLower);
  }
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime()) && value.toISOString().toLowerCase().includes(queryLower);
  }
  if (typeof value === "object") {
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (valueMatchesQuery(item, queryLower, seen)) return true;
      }
      return false;
    }
    for (const nested of Object.values(value)) {
      if (valueMatchesQuery(nested, queryLower, seen)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Case-insensitive substring search across a feature's attribute values.
 * Handles DuckDB BigInt values and nested objects/arrays without crashing like
 * raw `JSON.stringify(properties)`, and matches primitive values only (never
 * property keys or JSON punctuation).
 */
export function attributeValuesMatchQuery(
  properties: Record<string, unknown> | null | undefined,
  queryLower: string,
): boolean {
  if (!queryLower) return true;
  if (!properties) return false;
  const seen = new WeakSet<object>();
  seen.add(properties);
  for (const value of Object.values(properties)) {
    if (valueMatchesQuery(value, queryLower, seen)) return true;
  }
  return false;
}
