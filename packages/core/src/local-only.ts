declare const __NO_EXTERNAL_CDN__: boolean | undefined;

export function localOnlyEnabled(requested?: boolean): boolean {
  return (
    requested === true ||
    (typeof __NO_EXTERNAL_CDN__ !== "undefined" && __NO_EXTERNAL_CDN__ === true)
  );
}

/** Validate both configured endpoints and the final provider-generated URL. */
export function isLocalUrl(input: string): boolean {
  const value = input.trim();
  if (!value || /[\\\x00-\x1f]/.test(value) || value.startsWith("//")) return false;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) return true;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function terrainSourceUrl(source: string, localOnly = false): string {
  const url = source.trim().replace(/^cog-dem:\/\//i, "");
  if (!url || (localOnlyEnabled(localOnly) && !isLocalUrl(url)))
    throw new Error("Use a relative or loopback DEM URL in local-only mode.");
  return url;
}
