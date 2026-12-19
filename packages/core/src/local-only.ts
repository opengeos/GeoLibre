declare const __NO_EXTERNAL_CDN__: boolean | undefined;

/**
 * Whether external network calls must be blocked (explicit local-only flag or
 * a build compiled with `__NO_EXTERNAL_CDN__ === true`).
 */
export function localOnlyEnabled(requested?: boolean): boolean {
  return (
    requested === true ||
    (typeof __NO_EXTERNAL_CDN__ !== "undefined" && __NO_EXTERNAL_CDN__ === true)
  );
}

/**
 * Whether `input` targets a same-origin relative path or a loopback HTTP(S)
 * origin (`localhost`, `127.0.0.1`, `[::1]`). Rejects protocol-relative URLs
 * (`//host`), backslashes, control characters, and non-HTTP(S) schemes.
 */
export function isLocalUrl(input: string): boolean {
  const value = input.trim();
  if (!value || value.startsWith("//")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return false;
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    try {
      const resolved = new URL(value, "http://geolibre.local");
      return resolved.origin === "http://geolibre.local" && !resolved.pathname.startsWith("//");
    } catch {
      return false;
    }
  }
  try {
    const url = new URL(value);
    return (
      /^https?:$/.test(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}
