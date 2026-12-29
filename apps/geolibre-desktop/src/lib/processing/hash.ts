/**
 * SHA-256 helpers for provenance records. Uses the Web Crypto API that both
 * browsers and Node (tests) expose as `globalThis.crypto.subtle`; when it is
 * missing (very old webviews) the hash is omitted rather than faked.
 */

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 of a UTF-8 string as lowercase hex, or `null` when unavailable. */
export async function sha256Hex(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return toHex(digest);
}

/**
 * Hash a JSON-serialisable value by its canonical JSON text (stable key order),
 * so the same GeoJSON hashes the same regardless of property insertion order.
 */
export async function sha256Json(value: unknown): Promise<string | null> {
  return sha256Hex(canonicalJson(value));
}

/** Deterministic JSON: object keys sorted recursively, arrays kept in order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
