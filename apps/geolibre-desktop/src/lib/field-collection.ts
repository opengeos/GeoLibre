/**
 * Pure helpers for the Field Collection tool: defining a per-layer form schema,
 * validating captured attribute values, and building GeoJSON point features.
 *
 * Everything here is side-effect free so it can be unit tested without a DOM or
 * the app store. The React dialog (FieldCollectionDialog.tsx) owns the GPS,
 * map-click, and store wiring and delegates the data shaping to these functions.
 *
 * A "collection layer" is an ordinary `geojson` GeoLibreLayer tagged with
 * `metadata.fieldCollection === true` and carrying its schema under
 * `metadata.collectionSchema`. Both ride through `.geolibre.json` save/load via
 * the layer's free-form `metadata` bag, so collection layers reopen ready to use.
 */
import {
  coerceAttributeFormValue,
  coerceToFieldType,
  createLayerSliceSelector,
  getAttributeFormField,
  PHOTO_FULL_PROPERTY,
  PHOTO_PROPERTY,
  type AttributeFieldType,
  type AttributeFormConfig,
  type AttributeFormSection,
} from "@geolibre/core";
import type { Feature, FeatureCollection, LineString, Point, Polygon } from "geojson";

// Re-exported so existing importers (geotagged-photos, tests) keep a single
// import site; the canonical definitions live in @geolibre/core's schema.
export { PHOTO_FULL_PROPERTY, PHOTO_PROPERTY };

/** The attribute field kinds a collection form can declare. */
export type FieldType = "text" | "number" | "date" | "choice";

/** Geometry a collection layer captures. A layer holds one geometry type. */
/**
 * `"none"` is a table: its records have no location (a list of reviews or
 * photos linked to a point), so capture goes straight to the form.
 */
export type GeometryType = "point" | "line" | "polygon" | "none";

/** A captured coordinate as [lng, lat]. */
export type Vertex = [number, number];

export interface CollectionField {
  /** Stable, slugified property key written to every captured feature. */
  key: string;
  /** Human-readable label shown in the capture form. */
  label: string;
  type: FieldType;
  required?: boolean;
  /** Allowed values for `choice` fields. */
  options?: string[];
}

export interface CollectionSchema {
  fields: CollectionField[];
}

/** `metadata` keys used to tag a collection layer and store its schema. */
export const FIELD_COLLECTION_FLAG = "fieldCollection";
export const COLLECTION_SCHEMA_KEY = "collectionSchema";
export const COLLECTION_GEOMETRY_KEY = "collectionGeometry";
export const PHOTOS_PROPERTY = "geolibre_photos";
export const PHOTO_NAMES_PROPERTY = "geolibre_photo_names";

/** Property keys the tool manages itself; user fields must not reuse them. */
export const RESERVED_PROPERTY_KEYS: readonly string[] = [
  PHOTO_PROPERTY,
  PHOTO_FULL_PROPERTY,
  PHOTOS_PROPERTY,
  PHOTO_NAMES_PROPERTY,
];

export interface CollectionPhoto {
  src: string;
  name?: string;
}

/** Keep the first photo in the legacy property for existing popup/export consumers. */
export function buildPhotoProperties(photos: CollectionPhoto[]): Record<string, unknown> {
  if (photos.length === 0) return {};
  return {
    [PHOTO_PROPERTY]: photos[0].src,
    [PHOTOS_PROPERTY]: photos.map((photo) => photo.src),
    [PHOTO_NAMES_PROPERTY]: photos.map((photo) => photo.name ?? ""),
  };
}

/**
 * Cap each embedded data URL, not the combined size of an observation or session.
 */
export const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

/** Minimal structural view of a layer — avoids coupling this module to the store. */
export interface CollectionLayerLike {
  type: string;
  metadata?: Record<string, unknown> | null;
  geojson?: FeatureCollection;
}

export function emptyFeatureCollection(): FeatureCollection {
  return { type: "FeatureCollection", features: [] };
}

/** True when a layer is a field-collection target (geojson + tagged metadata). */
export function isCollectionLayer(layer: CollectionLayerLike): boolean {
  return layer.type === "geojson" && layer.metadata?.[FIELD_COLLECTION_FLAG] === true;
}

/** The parts of a layer the file-backing helpers read. */
export interface FileBackedLayerLike {
  sourcePath?: string;
  metadata: Record<string, unknown>;
}

/**
 * Whether a collection layer still reads its features from a local file, as a
 * layer imported from a QGIS/QField project does until something is captured
 * into it.
 */
export function isFileBackedCollectionLayer(layer: FileBackedLayerLike): boolean {
  return (
    layer.metadata.localFileReloadable === true ||
    (typeof layer.sourcePath === "string" &&
      layer.sourcePath !== "" &&
      !/^https?:\/\//i.test(layer.sourcePath))
  );
}

/**
 * The layer patch that detaches a file-backed collection layer from its file.
 *
 * Such a layer is saved as a path and re-read on reopen, which would silently
 * drop anything captured into it. From the first capture on the project's own
 * copy is the authoritative one, so the layer stops pointing at the file and
 * saves like a layer created here, with its features embedded. The path is
 * kept under `metadata.capturedFromPath` for reference.
 *
 * @param layer - The capture target as it is in the store.
 * @returns The patch to merge with the new `geojson`; empty when the layer is
 *   not file-backed.
 */
export function detachFromSourceFile(layer: FileBackedLayerLike): {
  sourcePath?: undefined;
  metadata?: Record<string, unknown>;
} {
  if (!isFileBackedCollectionLayer(layer)) return {};
  const { localFileReloadable: _reloadable, ...metadata } = layer.metadata;
  return {
    sourcePath: undefined,
    metadata: layer.sourcePath ? { ...metadata, capturedFromPath: layer.sourcePath } : metadata,
  };
}

/**
 * Pick the capture target when the Field Collection dialog opens.
 *
 * The target belongs to the collection *session*, not to the dialog, so a layer
 * the user switched to earlier survives closing and reopening the dialog.
 *
 * `currentId` distinguishes three states that the dialog's own `""` cannot:
 * `null` means the session has no target yet, so fall back to the first
 * collection layer; `""` means the user deliberately chose the "new layer"
 * setup step and must be left there even when the project has layers to offer;
 * an id is kept if it is still a collection layer, and falls back to the first
 * one when it has been removed.
 */
export function resolveTargetLayer(collectionLayerIds: string[], currentId: string | null): string {
  if (currentId === "") return "";
  if (currentId && collectionLayerIds.includes(currentId)) return currentId;
  return collectionLayerIds[0] ?? "";
}

/** Read a layer's stored collection schema, defaulting to an empty schema. */
export function getSchema(layer: CollectionLayerLike): CollectionSchema {
  const raw = layer.metadata?.[COLLECTION_SCHEMA_KEY];
  if (raw && typeof raw === "object" && Array.isArray((raw as Partial<CollectionSchema>).fields)) {
    return raw as CollectionSchema;
  }
  return { fields: [] };
}

/** Read a layer's captured geometry type, defaulting to `point`. */
export function getGeometryType(layer: CollectionLayerLike): GeometryType {
  const g = layer.metadata?.[COLLECTION_GEOMETRY_KEY];
  return g === "line" || g === "polygon" || g === "none" ? g : "point";
}

/** Minimum vertices a geometry needs before it can be finished/saved. */
export function minVertices(geometry: GeometryType): number {
  if (geometry === "polygon") return 3;
  if (geometry === "line") return 2;
  if (geometry === "none") return 0;
  return 1;
}

/** Build the metadata patch that tags a layer as a collection layer. */
export function collectionMetadata(
  schema: CollectionSchema,
  geometry: GeometryType = "point",
  existing: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...existing,
    [FIELD_COLLECTION_FLAG]: true,
    [COLLECTION_SCHEMA_KEY]: schema,
    [COLLECTION_GEOMETRY_KEY]: geometry,
  };
}

// Invisible characters that only change how the ones around them look: variation
// selectors, as in many emoji, and the zero-width (non-)joiners used inside words
// in Persian, Sinhala and other scripts.
const INVISIBLE_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u200c\u200d]/gu;
// A run of digits and letters of any script, each letter with its accents or vowel
// signs.
const KEY_WORD_RE = /(?:\p{L}\p{M}*|\p{Nd})+/gu;

/**
 * Slugify a human label into a safe property key, made unique against `taken`.
 * Letters of any script are kept, so "Высота, м" becomes `высота_м`.
 * Empty/symbol-only labels fall back to `field`, then `field_2`, `field_3`, …
 */
export function slugifyKey(label: string, taken: Iterable<string> = []): string {
  const text = label
    .replace(INVISIBLE_RE, "")
    .normalize("NFD")
    .toLowerCase()
    // The Turkish "İ" lowercases to "i" plus a combining dot, which can come after
    // other marks.
    .replace(/i(\p{M}*?)\u0307/gu, "i$1")
    .normalize("NFC");
  const base = text.match(KEY_WORD_RE)?.join("_") ?? "field";
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}_${i}`)) i += 1;
  return `${base}_${i}`;
}

/**
 * Turn a list of draft fields (label + type, no keys yet) into a finalized
 * schema: blank labels are dropped and stable unique keys are assigned.
 */
export function buildSchema(
  drafts: Array<{
    label: string;
    type: FieldType;
    required?: boolean;
    options?: string[];
  }>,
): CollectionSchema {
  const fields: CollectionField[] = [];
  // Reserve system-managed property keys so a user field (e.g. a "Photo" label
  // slugged to "photo") can't collide with the attached photo and be silently
  // overwritten when buildProperties merges the extras.
  const taken = new Set<string>(RESERVED_PROPERTY_KEYS);
  for (const draft of drafts) {
    if (!draft.label.trim()) continue;
    const key = slugifyKey(draft.label, taken);
    taken.add(key);
    const field: CollectionField = {
      key,
      label: draft.label.trim(),
      type: draft.type,
    };
    if (draft.required) field.required = true;
    if (draft.type === "choice" && draft.options?.length) {
      field.options = draft.options;
    }
    fields.push(field);
  }
  return { fields };
}

/** Parse a comma-separated options string into a trimmed, de-duplicated list. */
export function parseOptions(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(",")) {
    const v = part.trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** The target layer's declared field types (`GeoLibreLayer.fieldTypes`), when it has any. */
export type DeclaredFieldTypes = Readonly<Record<string, AttributeFieldType>> | undefined;

/** Validation code for a value a declared type rejects; the codes match the attribute form's. */
const DECLARED_TYPE_ERROR = {
  "not-integer": "integer",
  "not-number": "number",
  "not-date": "date",
  "not-boolean": "boolean",
} as const;

/**
 * The declared type that governs a schema field: a type declared on the layer
 * wins over the capture schema's own type, except for a choice field, whose
 * options are the schema's.
 */
function declaredTypeOf(field: CollectionField, fieldTypes: DeclaredFieldTypes) {
  return field.type === "choice" ? undefined : fieldTypes?.[field.key];
}

/** Normalize a raw form string into the typed value stored on the feature. */
export function coerceValue(type: FieldType, raw: string): string | number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (type === "number") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  // text, date (kept as an ISO yyyy-mm-dd string), and choice are stored verbatim.
  return trimmed;
}

/**
 * {@link coerceValue} by the layer's declared type when the field has one:
 * an integer column gets an integer or null, a date column `YYYY-MM-DD`, a
 * boolean column true/false. A value the declared type rejects is null, as a
 * bad number is for the schema's own `number` type.
 */
export function coerceFieldValue(
  field: CollectionField,
  raw: string,
  fieldTypes?: DeclaredFieldTypes,
): unknown {
  const declared = declaredTypeOf(field, fieldTypes);
  if (!declared) return coerceValue(field.type, raw);
  const typed = coerceToFieldType(raw, declared);
  if (!typed.ok) return null;
  return typeof typed.value === "string" ? typed.value.trim() : typed.value;
}

export interface ValidationResult {
  ok: boolean;
  /**
   * Field key → error code: `required`, `number`, `choice`, or for a field
   * with a declared type on the layer `integer`, `date`, `boolean`.
   */
  errors: Record<string, string>;
}

/**
 * Validate raw form values against a schema before building a feature. With
 * the layer's declared field types, a field that has one is checked against
 * it instead of the schema's type.
 */
export function validateForm(
  schema: CollectionSchema,
  values: Record<string, string>,
  fieldTypes?: DeclaredFieldTypes,
): ValidationResult {
  const errors: Record<string, string> = {};
  for (const field of schema.fields) {
    const raw = values[field.key] ?? "";
    const declared = declaredTypeOf(field, fieldTypes);
    if (declared) {
      const typed = coerceToFieldType(raw, declared);
      if (!typed.ok) errors[field.key] = DECLARED_TYPE_ERROR[typed.reason];
      else if (field.required && typed.value === null) errors[field.key] = "required";
      continue;
    }
    const coerced = coerceValue(field.type, raw);
    if (field.required && coerced === null) {
      errors[field.key] = "required";
      continue;
    }
    if (field.type === "number" && raw.trim() !== "" && coerced === null) {
      errors[field.key] = "number";
    } else if (
      field.type === "choice" &&
      coerced !== null &&
      field.options &&
      field.options.length > 0 &&
      !field.options.includes(String(coerced))
    ) {
      errors[field.key] = "choice";
    }
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

/** Build a typed properties object from raw form values plus any extras. */
export function buildProperties(
  schema: CollectionSchema,
  values: Record<string, string>,
  extra: Record<string, unknown> = {},
  fieldTypes?: DeclaredFieldTypes,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const field of schema.fields) {
    const v = coerceFieldValue(field, values[field.key] ?? "", fieldTypes);
    if (v !== null) props[field.key] = v;
  }
  return { ...props, ...extra };
}

/**
 * Like {@link buildProperties}, but fields configured in the layer's Attribute
 * Form designer coerce by their edit widget instead of the schema's field type
 * (a `number`/`range` widget stores a number, a `checkbox` stores a boolean),
 * so constraint expressions and downstream styling see properly typed values.
 */
export function buildPropertiesWithForm(
  schema: CollectionSchema,
  values: Record<string, string>,
  form: AttributeFormConfig | undefined,
  extra: Record<string, unknown> = {},
  fieldTypes?: DeclaredFieldTypes,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const field of schema.fields) {
    const config = getAttributeFormField(form, field.key);
    const raw = values[field.key] ?? "";
    const v = config
      ? coerceAttributeFormValue(config, raw)
      : coerceFieldValue(field, raw, fieldTypes);
    if (v !== null) props[field.key] = v;
  }
  return { ...props, ...extra };
}

/** Construct a GeoJSON point feature at the given coordinate. */
export function makePointFeature(
  lng: number,
  lat: number,
  properties: Record<string, unknown>,
): Feature<Point> {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [lng, lat] },
    properties,
  };
}

/** Construct a GeoJSON LineString feature from captured vertices. */
export function makeLineFeature(
  coords: Vertex[],
  properties: Record<string, unknown>,
): Feature<LineString> {
  return {
    type: "Feature",
    geometry: { type: "LineString", coordinates: coords.map((c) => [...c]) },
    properties,
  };
}

/**
 * Construct a GeoJSON Polygon feature from captured vertices, closing the ring
 * (repeating the first vertex at the end) if the caller didn't already.
 */
export function makePolygonFeature(
  coords: Vertex[],
  properties: Record<string, unknown>,
): Feature<Polygon> {
  const ring: Vertex[] = coords.map((c) => [...c] as Vertex);
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first && last && (first[0] !== last[0] || first[1] !== last[1])) {
    ring.push([...first] as Vertex);
  }
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [ring] },
    properties,
  };
}

/** Build the appropriate feature for a geometry type from captured vertices. */
export function buildGeometryFeature(
  geometry: GeometryType,
  coords: Vertex[],
  properties: Record<string, unknown>,
): Feature {
  if (geometry === "none") {
    // GeoJSON allows a feature without geometry; the typings do not say so.
    return { type: "Feature", geometry: null, properties } as unknown as Feature;
  }
  if (geometry === "line") return makeLineFeature(coords, properties);
  if (geometry === "polygon") return makePolygonFeature(coords, properties);
  const pt = coords[0];
  if (!pt) throw new Error("buildGeometryFeature: a point needs one vertex");
  return makePointFeature(pt[0], pt[1], properties);
}

/** Return a new FeatureCollection with `feature` appended (immutably). */
export function appendFeature(fc: FeatureCollection, feature: Feature): FeatureCollection {
  return { type: "FeatureCollection", features: [...fc.features, feature] };
}

/** A run of form fields shown together, under `title` when it has one. */
export interface FormFieldGroup {
  title: string;
  fields: CollectionField[];
}

/**
 * Arrange a capture form's fields under the form's sections (the tabs and
 * groups of a QGIS drag-and-drop layout).
 *
 * @param fields - The schema's fields, in schema order.
 * @param sections - The form's sections, if it has any.
 * @returns Groups in display order: the sections, then one untitled group of
 *   the fields no section lists. Without sections, one untitled group.
 */
export function orderFormFields(
  fields: readonly CollectionField[],
  sections: readonly AttributeFormSection[] | undefined,
): FormFieldGroup[] {
  if (!sections?.length) return [{ title: "", fields: [...fields] }];
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const placed = new Set<string>();
  const groups: FormFieldGroup[] = [];
  for (const section of sections) {
    const members = section.fields.flatMap((key) => {
      const field = byKey.get(key);
      if (!field || placed.has(key)) return [];
      placed.add(key);
      return [field];
    });
    if (members.length === 0) continue;
    // A group interrupted by a nested group whose fields are all elsewhere
    // would otherwise repeat its own heading back to back.
    const previous = groups[groups.length - 1];
    if (previous && previous.title === section.title && section.title !== "") {
      previous.fields.push(...members);
    } else groups.push({ title: section.title, fields: members });
  }
  const rest = fields.filter((field) => !placed.has(field.key));
  return rest.length > 0 ? [...groups, { title: "", fields: rest }] : groups;
}

/** A record just saved, kept so its child records can be added next. */
export interface SavedParent {
  layerId: string;
  properties: Record<string, unknown>;
}

/** A child layer a record can be added to, with the value that links it. */
export interface RelatedRecordTarget {
  layerId: string;
  layerName: string;
  /** The child's field that holds the link. */
  field: string;
  /** That field's label, to tell two links into the same layer apart. */
  fieldLabel: string;
  /** The parent's key, as the raw form string to pre-fill. */
  value: string;
}

/** The parts of a layer {@link relatedRecordTargets} reads. */
export interface RelatedLayerLike extends CollectionLayerLike {
  id: string;
  name: string;
  attributeForm?: AttributeFormConfig;
}

/**
 * Find the collection layers whose form links to a saved record's layer.
 *
 * @param parent - The record just saved.
 * @param layers - The project's layers.
 * @returns One target per child field that references the parent's layer and
 *   whose key the saved record actually carries.
 */
export function relatedRecordTargets(
  parent: SavedParent,
  layers: readonly RelatedLayerLike[],
): RelatedRecordTarget[] {
  const targets: RelatedRecordTarget[] = [];
  for (const layer of layers) {
    if (layer.id === parent.layerId || !isCollectionLayer(layer)) continue;
    for (const field of layer.attributeForm?.fields ?? []) {
      const relation = field.valueRelation;
      if (relation?.layerId !== parent.layerId) continue;
      const key = parent.properties[relation.keyField];
      if (key == null || key === "") continue;
      targets.push({
        layerId: layer.id,
        layerName: layer.name,
        field: field.field,
        fieldLabel: field.alias?.trim() || field.field,
        value: String(key),
      });
    }
  }
  return targets;
}

/**
 * The collection layers, as the `{ id, name }` the target picker and the
 * session effects read, so an edit to any other layer field does not
 * re-render this always-mounted dialog.
 */
export const createCollectionLayerSelector = () =>
  createLayerSliceSelector((layer) =>
    isCollectionLayer(layer) ? { id: layer.id, name: layer.name } : null,
  );
