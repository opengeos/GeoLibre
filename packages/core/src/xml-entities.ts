const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Decode the five predefined XML entities and numeric character references, each once: `&amp;lt;`
 * is the text `&lt;`. For XML read without a parser, or with a parser whose entity handling is off
 * so that a hostile DOCTYPE cannot expand entities.
 *
 * @param value - Raw text or attribute content.
 * @returns The decoded text. A reference to a code point that does not exist stays as written.
 */
export function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g,
    (match, decimal?: string, hex?: string, name?: string) => {
      if (name) return PREDEFINED[name];
      const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? "", 16);
      // fromCodePoint throws past the last code point, and the input is untrusted.
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}
