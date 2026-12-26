/**
 * RFC 4180 CSV cell quoting, shared by the CSV exporters (vector export, the
 * Raster Attribute Table). Kept dependency-free so pure modules (and their
 * `node --test` runs) can import it without dragging in browser-only bundles.
 *
 * @param value - The cell value; stringified with `String()`.
 * @returns The cell text, quoted when it contains a quote, comma, or newline.
 */
export function csvCell(value: unknown): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * A signed number as text, with standard decimal and thousands grouping
 * separators. It holds no operator, reference, or function, so a spreadsheet
 * cannot run it as a formula.
 */
const SIGNED_NUMBER =
  /^[+-](?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/i;

/**
 * Neutralizes spreadsheet formula injection in untrusted text destined for a
 * CSV cell: a leading `=`, `+`, `-`, `@`, tab, or CR would otherwise execute
 * as a formula when the file is opened in spreadsheet software (quoting alone
 * does not prevent this). Apply to free-text fields sourced from untrusted
 * input, not to numeric or format-validated cells. A signed number held as text
 * (`-74.01`, as every column of a delimited text import is) stays a number.
 *
 * @param text - The untrusted cell text.
 * @returns The text, prefixed with `'` when it starts with a formula trigger.
 */
export function spreadsheetSafeText(text: string): string {
  return /^[=+\-@\t\r]/.test(text) && !SIGNED_NUMBER.test(text) ? `'${text}` : text;
}
