/** A letter that a column name cannot hold, as the writer keeps names to ASCII. */
export const NON_ASCII = /[\u0080-\uffff]/;

function dbfFieldName(key: string, taken: Set<string>): string {
  // DBF field names are at most 10 characters; truncate and de-duplicate.
  let base = key.replace(/[^0-9A-Za-z_]/g, "_").slice(0, 10) || "field";
  // A name in another script would be all underscores.
  if (NON_ASCII.test(key) && /^_*$/.test(base)) base = "field";
  if (!taken.has(base.toUpperCase())) {
    taken.add(base.toUpperCase());
    return base;
  }
  for (let i = 1; i < 1000; i += 1) {
    const suffix = String(i);
    const candidate = `${base.slice(0, 10 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toUpperCase())) {
      taken.add(candidate.toUpperCase());
      return candidate;
    }
  }
  // Falling through means >999 fields share one 10-char prefix; returning a
  // name already in `taken` would write a duplicate DBF column. Fail loudly
  // instead of silently corrupting the file.
  throw new Error(`Cannot generate a unique DBF field name for "${key}" (>999 collisions).`);
}

/**
 * The Shapefile column name of each attribute, shared by the writer and the
 * export warning.
 *
 * ASCII names are given first. A column named "field" keeps its name that way,
 * and an attribute in another script takes what is left ("field1").
 *
 * @param keys Attribute names in column order.
 * @returns Map from each attribute name to its column name.
 */
export function dbfFieldNames(keys: readonly string[]): Map<string, string> {
  const ascii = keys.filter((key) => !NON_ASCII.test(key));
  const others = keys.filter((key) => NON_ASCII.test(key));
  const taken = new Set<string>();
  return new Map([...ascii, ...others].map((key) => [key, dbfFieldName(key, taken)]));
}
