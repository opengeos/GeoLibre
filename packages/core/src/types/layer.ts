import type { AttributeFieldType } from "../attribute-field-types";
import type { FeatureCollection } from "geojson";
import type { GeoArrowBatch } from "../geoarrow";
import type { LayerDerivation } from "../reactive-dataflow";
import type { StreamingLayerConfig } from "../streaming-layer";
import type { LayerType } from "./constants";
import type { LayerStyle } from "./style";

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

/**
 * Which end of a ranked popup field comes first: `"highest"` makes the largest
 * value 1st, `"lowest"` the smallest.
 */
export type PopupRankOrder = "highest" | "lowest";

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
  /**
   * Show where the value stands among the layer's features under it in the
   * click popup ("12th highest of 67"). Read for a `"number"` field of a layer
   * whose features GeoLibre holds; absent means no rank.
   */
  rank?: PopupRankOrder;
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
   * Declared attribute field types. GeoJSON values are
   * untyped, so this records what the data cannot express on its own: an
   * `integer` or ISO `date` column, or a type chosen when the field was
   * added. Editors coerce drafts and defaults to it and flag mismatches;
   * absent fields keep the inferred `typeof` behaviour.
   */
  fieldTypes?: Record<string, AttributeFieldType>;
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
 * Metadata key, set to `true` on an `image` layer whose rows are evenly spaced in
 * Web Mercator y rather than in latitude, as MapLibre stretches an image source.
 * NetCDF/HDF grids are baked that way so their values land at the right
 * latitude. The 3-D globe reads it to place the image with a Web Mercator
 * tiling scheme instead of a geographic one. Images without it, including
 * NetCDF layers saved before the flag existed, are taken as evenly spaced in
 * latitude. A grid added to a map in another CRS is baked with rows evenly spaced
 * in latitude and records `false`, so changing its colormap keeps them.
 */
export const MERCATOR_ROWS_METADATA_KEY = "mercatorRows";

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
