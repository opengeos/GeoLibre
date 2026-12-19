/**
 * Whether external network calls must be blocked via an explicit local-only
 * flag (`geocoding.localOnly` or `VITE_GEOCODER_LOCAL_ONLY=1`). Kept
 * independent of `__NO_EXTERNAL_CDN__` so CDN-stripped builds can still reach
 * approved intranet or configured geocoders unless local-only mode is set.
 */
export function localOnlyEnabled(requested?: boolean): boolean {
  return requested === true;
}

/**
 * Whether `input` is a safe root-relative path (`/...`) on the current origin.
 * Rejects protocol-relative URLs (`//host`), paths that normalize to `//`,
 * backslashes, and control characters.
 */
export function isRootRelativeUrl(input: string): boolean {
  const value = input.trim();
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return false;
  }
  try {
    const resolved = new URL(value, "http://geolibre.local");
    return resolved.origin === "http://geolibre.local" && !resolved.pathname.startsWith("//");
  } catch {
    return false;
  }
}

/**
 * Whether `input` targets a same-origin root-relative path (`/...`) or a
 * loopback HTTP(S) origin (`localhost`, `127.0.0.1`, `[::1]`). Rejects bare
 * relative paths, protocol-relative URLs (`//host`), backslashes, control
 * characters, and non-HTTP(S) schemes.
 */
export function isLocalUrl(input: string): boolean {
  const value = input.trim();
  if (!value || value.startsWith("//")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return false;
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return isRootRelativeUrl(value);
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
