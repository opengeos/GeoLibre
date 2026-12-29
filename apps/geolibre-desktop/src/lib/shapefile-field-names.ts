/** A letter that a column name cannot hold, as the writer keeps names to ASCII. */
export const NON_ASCII = /[\u0080-\uffff]/;

/** Whether nothing readable is left of a name in ASCII ("порода" would be "______"). */
function isUnreadable(key: string): boolean {
  return NON_ASCII.test(key) && !/[0-9A-Za-z]/.test(key.slice(0, 10));
}

function dbfFieldName(key: string, taken: Set<string>): string {
  // DBF field names are at most 10 characters; truncate and de-duplicate.
  const base = (!isUnreadable(key) && key.replace(/[^0-9A-Za-z_]/g, "_").slice(0, 10)) || "field";
  if (!taken.has(base.toUpperCase())) {
    taken.add(base.toUpperCase());
    return base;
  }
  for (let i = 1; i < 10_000; i += 1) {
    const suffix = String(i);
    const candidate = `${base.slice(0, 10 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toUpperCase())) {
      taken.add(candidate.toUpperCase());
      return candidate;
    }
  }
  // Falling through means >9999 fields share one name, more than the header of a
  // DBF file can hold; returning a name already in `taken` would write a
  // duplicate column. Fail loudly instead of silently corrupting the file.
  throw new Error(`Cannot generate a unique DBF field name for "${key}" (>9999 collisions).`);
}

/**
 * The Shapefile column name of each attribute, shared by the writer and the
 * export warning.
 *
 * An attribute with no readable name in ASCII is called "field". Such names are
 * given last, so they take none that another column has: with a real "field" in
 * the layer they start at "field1".
 *
 * @param keys Attribute names in column order.
 * @returns Map from each attribute name to its column name.
 */
export function dbfFieldNames(keys: readonly string[]): Map<string, string> {
  const ordered = [...keys.filter((key) => !isUnreadable(key)), ...keys.filter(isUnreadable)];
  const taken = new Set<string>();
  return new Map(ordered.map((key) => [key, dbfFieldName(key, taken)]));
}
