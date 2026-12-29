/**
 * Declared attribute field types.
 *
 * GeoJSON properties are untyped, so the attribute table infers a column's
 * type from its first non-null value. A field added as "integer" or "date"
 * needs a declaration the inference cannot give: it lives in
 * `layer.fieldTypes` (persisted with the project) and drives how cell drafts,
 * defaults and calculator results are coerced and validated.
 */

export type AttributeFieldType = "text" | "number" | "integer" | "boolean" | "date";

export const ATTRIBUTE_FIELD_TYPES: readonly AttributeFieldType[] = [
  "text",
  "number",
  "integer",
  "boolean",
  "date",
];

export function isAttributeFieldType(value: unknown): value is AttributeFieldType {
  return typeof value === "string" && (ATTRIBUTE_FIELD_TYPES as readonly string[]).includes(value);
}

/** Keep only well-formed entries of a `fieldTypes` map read from a project. */
export function normalizeFieldTypes(
  value: unknown,
): Record<string, AttributeFieldType> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, AttributeFieldType> = {};
  for (const [key, type] of Object.entries(value as Record<string, unknown>)) {
    if (key && isAttributeFieldType(type)) out[key] = type;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` and a real calendar day (no 2026-02-30). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

/**
 * Format a Date, epoch milliseconds or ISO 8601 text (`YYYY-MM-DD`, optionally
 * followed by a time) as `YYYY-MM-DD`; null when it is not one. Only the ISO
 * form is accepted as text: `12/27/2026` and `27/12/2026` are ambiguous, and
 * `Date.parse` would silently roll an invalid `2026-02-30` over to March.
 */
export function toIsoDate(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "string") {
    const text = value.trim();
    const day = text.slice(0, 10);
    if (!isIsoDate(day)) return null;
    if (text.length === 10) return day;
    const rest = text.charAt(10);
    if (rest !== "T" && rest !== " ") return null;
    return Number.isNaN(new Date(text.replace(" ", "T")).getTime()) ? null : day;
  }
  const date = value instanceof Date ? value : typeof value === "number" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

export type TypedValueResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "not-integer" | "not-number" | "not-date" | "not-boolean" };

/**
 * Coerce a text draft to a declared type. Empty text is null for every type.
 * Rejections carry a reason so the cell can be marked invalid instead of
 * silently storing text in a typed column.
 */
export function coerceToFieldType(draft: string, type: AttributeFieldType): TypedValueResult {
  const text = draft.trim();
  if (text === "") return { ok: true, value: null };
  switch (type) {
    case "text":
      return { ok: true, value: draft };
    case "number": {
      const value = Number(text);
      return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: "not-number" };
    }
    case "integer": {
      if (!/^[+-]?\d+$/.test(text)) return { ok: false, reason: "not-integer" };
      const value = Number(text);
      return Number.isSafeInteger(value)
        ? { ok: true, value }
        : { ok: false, reason: "not-integer" };
    }
    case "boolean": {
      const normalized = text.toLowerCase();
      if (normalized === "true" || normalized === "1" || normalized === "yes")
        return { ok: true, value: true };
      if (normalized === "false" || normalized === "0" || normalized === "no")
        return { ok: true, value: false };
      return { ok: false, reason: "not-boolean" };
    }
    case "date": {
      const iso = toIsoDate(text);
      return iso ? { ok: true, value: iso } : { ok: false, reason: "not-date" };
    }
  }
}

/** Whether a stored value satisfies a declared type (null always does). */
export function valueMatchesFieldType(value: unknown, type: AttributeFieldType): boolean {
  if (value == null) return true;
  switch (type) {
    case "text":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "date":
      return isIsoDate(value);
  }
}

/**
 * The declared type of a column, else the inferred `typeof` string mapped to
 * a field type, else undefined.
 */
export function effectiveFieldType(
  declared: Record<string, AttributeFieldType> | undefined,
  column: string,
  inferred?: string,
): AttributeFieldType | undefined {
  const explicit = declared?.[column];
  if (explicit) return explicit;
  if (inferred === "number") return "number";
  if (inferred === "boolean") return "boolean";
  if (inferred === "string") return "text";
  return undefined;
}
