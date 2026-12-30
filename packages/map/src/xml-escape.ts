/** Encode every character as a numeric reference, which XML readers do not trim or normalize. */
function characterReferences(text: string): string {
  return Array.from(text, (c) => `&#${c.codePointAt(0)};`).join("");
}

/**
 * Escape a value for XML text/attribute content. Edge whitespace is written as
 * character references: readers may trim it, and a category's " A" spelling
 * needs it.
 */
export function xmlEscape(value: string): string {
  const core = value.trim();
  const start = core ? value.length - value.trimStart().length : value.length;
  return (
    characterReferences(value.slice(0, start)) +
    core
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;") +
    characterReferences(value.slice(start + core.length))
  );
}
