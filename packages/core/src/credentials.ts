import { isHeaderReferenceOnly } from "./header-references";
import projectConstants from "./project-constants.json";
import type { GeoLibreProject, LayerConnection, LayerStyle } from "./types";

/**
 * Project fields whose values are credentials. Keep this registry as the
 * schema-level inventory. Keep the explicit preference/plugin handling in
 * redactProjectCredentials in sync when adding entries outside layer config.
 */
export const PROJECT_CREDENTIAL_FIELDS = {
  preferences: ["environmentVariables", "geocoding.apiKeys"],
  layerConfiguration: [
    "requestHeaders",
    "headers",
    "authorization",
    "apiKey",
    "apiKeys",
    "accessToken",
    "token",
    "password",
    "clientSecret",
    "connectionString",
    "secret",
    "bearer",
    "auth",
    "authKey",
    "sasToken",
    "subscriptionKey",
    "signature",
    "pwd",
  ],
  pluginState: ["plugins.settings"],
} as const;

/**
 * Plugin settings that survive redaction: plugin id to the sub-keys kept from
 * its blob, or `null` to keep the whole blob.
 *
 * A plugin's settings are free-form and an external plugin can persist a
 * credential there, so the default is to drop all of it. What is listed here is
 * map-control *composition* — the swipe split, legend entries and colors, the
 * colorbar's range and ramp — which is what a shared or exported project needs
 * in order to render the map it was built as, and is structured rather than
 * free text. Dropping it silently stripped every legend, colorbar, and swipe
 * from an export.
 *
 * The components plugin's `html` sub-key is deliberately absent: it holds a
 * custom HTML panel the user authored by hand (`ComponentHtmlGuiEntryState`),
 * so it can carry anything, including a URL with a token in it. It is dropped
 * like any unknown blob. Mirrored by `PUBLISHABLE_PLUGIN_SETTINGS` in
 * `python/src/geolibre/project/credentials.py`; the two must agree.
 */
export const PUBLISHABLE_PLUGIN_SETTINGS: Readonly<Record<string, readonly string[] | null>> =
  projectConstants.PUBLISHABLE_PLUGIN_SETTINGS;

export interface CredentialRedactionResult {
  project: GeoLibreProject;
  /** Stable project paths removed or rewritten by the redaction pass. */
  redactedPaths: string[];
  /**
   * Opaque `path=hash` fingerprints identifying *which* secret sat at each
   * redacted path. A caller that remembers an explicit "keep credentials"
   * decision compares these between saves, so a different credential, such as
   * a swapped layer or rotated token, is confirmed again instead of being
   * written to disk under the earlier answer. Paths alone cannot carry that:
   * they are positional, so a replacement layer inherits the path of the one it
   * replaced.
   */
  redactedFingerprints: string[];
  /**
   * Whether any redacted value could not be serialized, and so has no entry in
   * {@link redactedFingerprints}. Such a value cannot be compared with what the
   * user accepted, so a caller reusing a remembered decision must ask again
   * rather than assume the unfingerprintable credential is unchanged.
   */
  hasUnfingerprintableCredential: boolean;
  /** Number of individual credential-bearing fields removed or rewritten. */
  redactedCount: number;
}

/** Collector threaded through the redaction pass. */
interface RedactionAccumulator {
  paths: string[];
  fingerprints: string[];
  count: number;
  /** Whether some redacted value could not be serialized, and so not fingerprinted. */
  unfingerprintable: boolean;
}

/**
 * Hash a credential value to a short, stable 64-bit token: two independent
 * FNV-1a-style lanes, the first with the canonical FNV prime and the second
 * with a MurmurHash3 mixing constant so the lanes do not move together.
 *
 * The digest never leaves memory and is only ever compared for equality, so it
 * needs to be stable and cheap rather than cryptographic. Hashing rather than
 * retaining the value keeps the secret itself out of the remembered choices.
 *
 * A collision costs a *missed* confirmation, not a spurious one: a caller
 * comparing fingerprints would treat a different secret as one the user already
 * accepted. That is why this is 64 bits rather than 32, and why a value that
 * cannot be serialized returns null rather than hashing a lossy `String(value)`
 * that would collapse every such value onto `[object Object]`.
 *
 * @returns The digest, or null when the value cannot be serialized.
 */
function fingerprintValue(value: unknown): string | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    return null;
  }
  let low = 0x811c9dc5;
  let high = 0x27220a95;
  for (let index = 0; index < serialized.length; index += 1) {
    const code = serialized.charCodeAt(index);
    low = Math.imul(low ^ code, 0x01000193);
    high = Math.imul(high ^ code, 0x85ebca6b);
  }
  return `${(low >>> 0).toString(36)}.${(high >>> 0).toString(36)}`;
}

/** Record one redaction, with the fingerprint of the value being removed. */
function recordRedaction(
  accumulator: RedactionAccumulator,
  path: string,
  value: unknown,
  count = 1,
): void {
  const digest = fingerprintValue(value);
  accumulator.paths.push(path);
  // A value that cannot be serialized fails closed: it is reported through
  // `hasUnfingerprintableCredential` rather than fingerprinted, so a caller
  // asks again instead of reusing an answer it cannot verify still applies.
  if (digest === null) accumulator.unfingerprintable = true;
  else accumulator.fingerprints.push(`${path}=${digest}`);
  accumulator.count += count;
}

/**
 * Fold the spellings of one credential name together, so `apiKey`, `api_key`,
 * `api-key`, and `APIKEY` are a single registry entry on both the object-key
 * and the URL-parameter side.
 */
function normalizeCredentialName(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, "");
}

const SENSITIVE_KEYS = new Set(
  PROJECT_CREDENTIAL_FIELDS.layerConfiguration.map(normalizeCredentialName),
);
/**
 * Credential names in query strings. This is the wider of the two registries by
 * design: everything here is also an object-key credential *except* `key` and
 * the Azure SAS positional parameters (`sv`/`sr`/`st`/`se`/`sp`/`sig`/`skoid`),
 * which are only credentials because of where they appear. As configuration
 * field names they collide with ordinary state — `sr` is a spatial reference on
 * an ArcGIS source, `key` is a generic identifier — so matching them on object
 * keys would silently drop layer configuration rather than a secret.
 */
const URL_CREDENTIAL_PARAMS = new Set(
  [
    ...PROJECT_CREDENTIAL_FIELDS.layerConfiguration,
    "key",
    "tk",
    "sig",
    "se",
    "sp",
    "sv",
    "sr",
    "st",
    "skoid",
    "sktid",
    "skt",
    "ske",
    "sks",
    "skv",
    "scid",
    "awsaccesskeyid",
    "googleaccessid",
    "access_key",
    "secret_key",
    "private_key",
    "x-api-key",
  ].map(normalizeCredentialName),
);
/**
 * Depth at which the redaction pass stops descending and fails closed.
 * Exported so a caller that predicts what redaction will remove (the Share
 * dialog's readiness check) scans exactly as deep as this pass does, instead of
 * keeping a second, shallower cap that would silently disagree.
 */
export const MAX_REDACT_DEPTH = 12;

/** Whether an object key in layer/plugin configuration holds a credential. */
export function isCredentialFieldName(name: string): boolean {
  return SENSITIVE_KEYS.has(normalizeCredentialName(name));
}

/**
 * A URL parameter's name as written, decoded as `URLSearchParams` decodes it:
 * `+` as a space, then its percent escapes. A name with a malformed escape
 * comes back as written, so it keeps its `%` and can't read as a known name.
 */
function decodeUrlParamName(name: string): string {
  const spaced = name.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    // Malformed names cannot match the registry, but must not break export.
    return spaced;
  }
}

function isCredentialParam(name: string): boolean {
  const lowered = decodeUrlParamName(name).toLowerCase();
  const normalized = normalizeCredentialName(lowered);
  return (
    URL_CREDENTIAL_PARAMS.has(normalized) ||
    lowered.startsWith("x-amz-") ||
    lowered.startsWith("x-goog-") ||
    normalized.startsWith("xamz") ||
    normalized.startsWith("xgoog")
  );
}

/**
 * Whether a URL query-parameter name carries a credential. This is the wider of
 * the two registries (see `URL_CREDENTIAL_PARAMS`). Exported so a caller that
 * must leave the parameter in place — the native diagnostics log rewrites its
 * value to `[redacted]` rather than dropping the pair — shares this registry
 * instead of keeping a second, narrower list that can drift from it.
 */
export function isCredentialUrlParam(name: string): boolean {
  return isCredentialParam(name);
}

function hasCredentialParameter(value: string): boolean {
  return value.split("&").some((pair) => pair !== "" && isCredentialParam(pair.split("=", 1)[0]));
}

/**
 * Whether a URL-shaped string carries userinfo (`user:pass@`) or a credential
 * query/fragment parameter. Unlike checking `redactUrlCredentials(url) !== url`,
 * this ignores non-secret query cleanup such as an empty trailing `&`.
 */
export function urlHasCredentials(value: string): boolean {
  if (!value) return false;
  const hashIndex = value.indexOf("#");
  const beforeHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? undefined : value.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf("?");
  const base = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : beforeHash.slice(queryIndex + 1);

  const schemeIndex = base.indexOf("://");
  if (schemeIndex !== -1) {
    const authorityStart = schemeIndex + 3;
    const authorityEnd = base.indexOf("/", authorityStart);
    const authority = base.slice(authorityStart, authorityEnd === -1 ? undefined : authorityEnd);
    if (authority.includes("@")) return true;
  }
  if (query !== undefined && hasCredentialParameter(query)) return true;
  if (fragment !== undefined && fragment.includes("=") && hasCredentialParameter(fragment)) {
    return true;
  }
  return false;
}

/**
 * Whether one `name=value` pair of a URL query, as written, is a `token`
 * parameter. ArcGIS reads parameter names in any case, so `TOKEN` counts, and
 * the name is decoded first, so `t%6Fken` does too.
 */
function isTokenParam(pair: string): boolean {
  return decodeUrlParamName(pair.split("=", 1)[0]).toLowerCase() === "token";
}

/**
 * The token in a URL's query, as ArcGIS reads it: the first `token` parameter
 * with a value, its name in any case or percent-encoding. An empty `token=`
 * carries nothing, so it's passed over.
 *
 * @param url - The URL.
 * @returns The token, decoded, or `undefined` when the URL has none.
 */
export function urlTokenParam(url: URL): string | undefined {
  for (const pair of url.search.slice(1).split("&")) {
    if (!isTokenParam(pair)) continue;
    const [value] = new URLSearchParams(pair).values();
    if (value) return value;
  }
  return undefined;
}

/**
 * The URL without its `token` parameters, each read as {@link urlTokenParam}
 * reads one, empty ones included, and with the rest of its query as written.
 * An empty pair (`&&`) carries nothing, so it goes too.
 *
 * @param url - The URL.
 * @returns The URL without them, or `null` when it has none.
 */
export function withoutUrlTokenParams(url: URL): string | null {
  const pairs = url.search.slice(1).split("&").filter(Boolean);
  const kept = pairs.filter((pair) => !isTokenParam(pair));
  if (kept.length === pairs.length) return null;
  const stripped = new URL(url.href);
  stripped.search = kept.length ? `?${kept.join("&")}` : "";
  return stripped.href;
}

function redactParameterString(value: string): string {
  return value
    .split("&")
    .filter((pair) => pair !== "" && !isCredentialParam(pair.split("=", 1)[0]))
    .join("&");
}

/**
 * Remove credentials from URL-shaped values without encoding tile-template
 * placeholders such as `{z}/{x}/{y}`.
 */
const EMBEDDED_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

function splitUnbalancedTrailingParens(url: string): [string, string] {
  let openCount = 0;
  for (let i = 0; i < url.length; i += 1) {
    if (url[i] === "(") openCount += 1;
    else if (url[i] === ")") openCount -= 1;
  }
  let end = url.length;
  while (openCount < 0 && end > 0 && url[end - 1] === ")") {
    end -= 1;
    openCount += 1;
  }
  return [url.slice(0, end), url.slice(end)];
}

function redactSingleUrlCredentials(value: string): string {
  const hashIndex = value.indexOf("#");
  const beforeHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? undefined : value.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf("?");
  let base = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : beforeHash.slice(queryIndex + 1);

  const schemeIndex = base.indexOf("://");
  if (schemeIndex !== -1) {
    const authorityStart = schemeIndex + 3;
    const authorityEnd = base.indexOf("/", authorityStart);
    const authority = base.slice(authorityStart, authorityEnd === -1 ? undefined : authorityEnd);
    const at = authority.lastIndexOf("@");
    if (at !== -1) {
      base =
        base.slice(0, authorityStart) +
        authority.slice(at + 1) +
        (authorityEnd === -1 ? "" : base.slice(authorityEnd));
    }
  }

  const keptQuery = query === undefined ? undefined : redactParameterString(query);
  const keptFragment =
    fragment === undefined || !fragment.includes("=") ? fragment : redactParameterString(fragment);
  // Nothing was a credential: hand the value back untouched. Reassembling it
  // would still drop an empty query or fragment, so plain text that merely
  // ends in "?" (a form label such as "Position locked?") would come back
  // changed and be reported, and saved, as a stripped credential.
  if (
    base === (queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex)) &&
    keptQuery === query &&
    keptFragment === fragment
  ) {
    return value;
  }
  return base + (keptQuery ? `?${keptQuery}` : "") + (keptFragment ? `#${keptFragment}` : "");
}

/**
 * Remove credentials from URL-shaped values (or free text / SQL embedding one
 * or more URLs) without encoding tile-template placeholders such as
 * `{z}/{x}/{y}`.
 */
export function redactUrlCredentials(value: string): string {
  const firstScheme = value.indexOf("://");
  if (firstScheme !== -1) {
    const hasMultipleUrls = value.indexOf("://", firstScheme + 3) !== -1;
    const isStandaloneUrl =
      /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/[\s<>]/.test(value) && !hasMultipleUrls;
    if (!isStandaloneUrl) {
      return value.replace(EMBEDDED_URL_RE, (match) => {
        const [candidate, trailing] = splitUnbalancedTrailingParens(match);
        return redactSingleUrlCredentials(candidate) + trailing;
      });
    }
  }
  return redactSingleUrlCredentials(value);
}

function decodeXmlTextEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) {
      const code = parseInt(ref.slice(2), 16);
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    }
    if (ref.startsWith("#")) {
      const code = Number(ref.slice(1));
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    }
    switch (ref.toLowerCase()) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return match;
    }
  });
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const SVG_DATA_URL_RE = /^(data:image\/svg\+xml[^,]*),(.*)$/is;
const MAX_SVG_DATA_URL_DEPTH = 8;

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 48 && code <= 57) ||
    code === 43 || // +
    code === 45 || // -
    code === 46 // .
  );
}

/**
 * Redact URLs inside an already XML-decoded text string (attribute value,
 * text node, CDATA, or `<style>` body), stopping at an unmatched `)` only when
 * directly preceded by CSS `url(`. Uses forward `indexOf("://")` scanning so
 * attacker-controlled runs like `a.a.a...` stay strictly O(n).
 */
function redactUrlsInDecodedSvgText(text: string): string {
  if (!text.includes("://")) return text;
  let out = "";
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const sep = text.indexOf("://", searchFrom);
    if (sep === -1) break;
    let start = sep;
    while (start > cursor && isSchemeChar(text.charCodeAt(start - 1))) {
      start -= 1;
    }
    if (start === sep || !isAsciiAlpha(text.charCodeAt(start))) {
      searchFrom = sep + 3;
      continue;
    }
    // Bounded lookbehind window avoids quadratic prefix slicing on large SVGs.
    const prefixWindow = text.slice(Math.max(0, start - 64), start);
    const inCssUrl = /url\(\s*$/i.test(prefixWindow);
    let end = sep + 3;
    let parenDepth = 0;
    while (end < text.length) {
      const ch = text[end];
      if (/\s/.test(ch) || ch === '"' || ch === "'" || ch === "<" || ch === ">") break;
      if (inCssUrl) {
        if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          if (parenDepth === 0) break;
          parenDepth -= 1;
        }
      }
      end += 1;
    }
    const rawUrl = text.slice(start, end);
    const redacted = redactSingleUrlCredentials(rawUrl);
    out += text.slice(cursor, start);
    out += redacted;
    cursor = end;
    searchFrom = end;
  }
  out += text.slice(cursor);
  return out;
}

function escapeXmlTextNode(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\]\]>/g, "]]&gt;");
}

function redactDecodedSvgAttributeValue(decoded: string): string {
  if (!decoded.includes("://")) return decoded;
  const firstScheme = decoded.indexOf("://");
  const hasMultipleUrls = decoded.indexOf("://", firstScheme + 3) !== -1;
  const isStandaloneUrl =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(decoded) && !/\s/.test(decoded) && !hasMultipleUrls;
  if (isStandaloneUrl) {
    return redactSingleUrlCredentials(decoded);
  }
  return redactUrlsInDecodedSvgText(decoded);
}

function isXmlTagStartChar(code: number): boolean {
  return isAsciiAlpha(code) || code === 95 || code === 58; // A-Z, a-z, _, :
}

function isXmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Linear, forward-only XML/SVG redactor. Scans comments, CDATA sections,
 * element start-tag attributes, and text nodes in one O(n) pass so stray
 * quotes in comments or text cannot mask attributes, mixed CDATA + entity
 * text is handled segment by segment, and large SVGs never backtrack.
 */
function redactSvgMarkup(svg: string, depth = 0): string {
  const n = svg.length;
  let out = "";
  let i = 0;

  while (i < n) {
    if (svg.charCodeAt(i) !== 60) {
      // Ordinary text node (covers `<metadata>`, `<text>`, and non-CDATA `<style>` segments).
      const nextLt = svg.indexOf("<", i);
      const end = nextLt === -1 ? n : nextLt;
      const slice = svg.slice(i, end);
      if (slice.includes("://") || slice.includes("&")) {
        const decoded = slice.includes("&") ? decodeXmlTextEntities(slice) : slice;
        const redacted = redactUrlsInDecodedSvgText(decoded);
        out += redacted !== decoded ? escapeXmlTextNode(redacted) : slice;
      } else {
        out += slice;
      }
      i = end;
      continue;
    }

    // Comment: `<!-- ... -->`
    if (svg.startsWith("<!--", i)) {
      const close = svg.indexOf("-->", i + 4);
      const end = close === -1 ? n : close + 3;
      const bodyEnd = close === -1 ? n : close;
      const body = svg.slice(i + 4, bodyEnd);
      const redacted = redactUrlsInDecodedSvgText(body);
      out += redacted !== body ? `<!--${redacted}${close === -1 ? "" : "-->"}` : svg.slice(i, end);
      i = end;
      continue;
    }

    // CDATA section: `<![CDATA[ ... ]]>`
    if (svg.startsWith("<![CDATA[", i)) {
      const close = svg.indexOf("]]>", i + 9);
      const end = close === -1 ? n : close + 3;
      const bodyEnd = close === -1 ? n : close;
      const body = svg.slice(i + 9, bodyEnd);
      const redacted = redactUrlsInDecodedSvgText(body);
      out +=
        redacted !== body ? `<![CDATA[${redacted}${close === -1 ? "" : "]]>"}` : svg.slice(i, end);
      i = end;
      continue;
    }

    // Processing instruction: `<? ... ?>`
    if (svg.startsWith("<?", i)) {
      const close = svg.indexOf("?>", i + 2);
      const end = close === -1 ? n : close + 2;
      const bodyEnd = close === -1 ? n : close;
      const body = svg.slice(i + 2, bodyEnd);
      const redacted = redactUrlsInDecodedSvgText(body);
      out += redacted !== body ? `<?${redacted}${close === -1 ? "" : "?>"}` : svg.slice(i, end);
      i = end;
      continue;
    }

    // Declaration (`<!DOCTYPE ...>` including optional `[ ... ]` internal subset)
    if (i + 1 < n && svg.charCodeAt(i + 1) === 33) {
      let cursor = i + 2;
      let bracketDepth = 0;
      let inQuote = 0;
      while (cursor < n) {
        const c = svg.charCodeAt(cursor);
        if (inQuote !== 0) {
          if (c === inQuote) inQuote = 0;
        } else if (c === 34 || c === 39) {
          inQuote = c;
        } else if (c === 91) {
          bracketDepth += 1;
        } else if (c === 93 && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (c === 62 && bracketDepth === 0) {
          break;
        }
        cursor += 1;
      }
      const closed = cursor < n && svg.charCodeAt(cursor) === 62;
      const end = closed ? cursor + 1 : n;
      const body = svg.slice(i + 2, cursor);
      const redacted = redactUrlsInDecodedSvgText(body);
      out += redacted !== body ? `<!${redacted}${closed ? ">" : ""}` : svg.slice(i, end);
      i = end;
      continue;
    }

    // Closing tag (`</...>`)
    if (i + 1 < n && svg.charCodeAt(i + 1) === 47) {
      const close = svg.indexOf(">", i + 2);
      const end = close === -1 ? n : close + 1;
      out += svg.slice(i, end);
      i = end;
      continue;
    }

    // Element start tag: `<tagName attr="val" ...>`
    if (i + 1 < n && isXmlTagStartChar(svg.charCodeAt(i + 1))) {
      const tagStart = i;
      i += 2;
      while (i < n) {
        const c = svg.charCodeAt(i);
        if (isXmlWhitespace(c) || c === 62 || c === 47) break;
        i += 1;
      }
      out += svg.slice(tagStart, i);

      while (i < n) {
        // Whitespace before next attribute or tag close
        const wsStart = i;
        while (i < n && isXmlWhitespace(svg.charCodeAt(i))) i += 1;
        if (i > wsStart) out += svg.slice(wsStart, i);
        if (i >= n) break;

        const ch = svg.charCodeAt(i);
        if (ch === 62) {
          out += ">";
          i += 1;
          break;
        }
        if (ch === 47 && i + 1 < n && svg.charCodeAt(i + 1) === 62) {
          out += "/>";
          i += 2;
          break;
        }

        // Attribute name
        const nameStart = i;
        while (i < n) {
          const c = svg.charCodeAt(i);
          if (isXmlWhitespace(c) || c === 61 || c === 62 || c === 47 || c === 34 || c === 39) {
            break;
          }
          i += 1;
        }
        if (i === nameStart) {
          // Unexpected character inside start tag; consume one char to guarantee progress.
          out += svg[i];
          i += 1;
          continue;
        }
        out += svg.slice(nameStart, i);

        // Optional whitespace before `=`
        const preEqStart = i;
        while (i < n && isXmlWhitespace(svg.charCodeAt(i))) i += 1;
        if (i > preEqStart) out += svg.slice(preEqStart, i);

        if (i >= n || svg.charCodeAt(i) !== 61) continue;
        out += "=";
        i += 1;

        // Optional whitespace after `=`
        const postEqStart = i;
        while (i < n && isXmlWhitespace(svg.charCodeAt(i))) i += 1;
        if (i > postEqStart) out += svg.slice(postEqStart, i);
        if (i >= n) break;

        const quoteCode = svg.charCodeAt(i);
        if (quoteCode === 34 || quoteCode === 39) {
          const quote = svg[i];
          const valStart = i + 1;
          const closeIdx = svg.indexOf(quote, valStart);
          if (closeIdx === -1) {
            out += svg.slice(i);
            i = n;
            break;
          }
          const rawVal = svg.slice(valStart, closeIdx);
          const decoded = rawVal.includes("&") ? decodeXmlTextEntities(rawVal) : rawVal;
          let redacted = decoded;
          if (SVG_DATA_URL_RE.test(decoded.trim())) {
            // Fail closed when recursion depth is exceeded so deeply nested
            // SVG data URLs cannot smuggle unchecked credentials.
            redacted =
              depth < MAX_SVG_DATA_URL_DEPTH ? redactSvgCredentials(decoded, depth + 1) : "";
          } else if (decoded.includes("://")) {
            redacted = redactDecodedSvgAttributeValue(decoded);
          }
          out +=
            redacted !== decoded
              ? `${quote}${escapeXmlText(redacted)}${quote}`
              : `${quote}${rawVal}${quote}`;
          i = closeIdx + 1;
        } else {
          const unqStart = i;
          while (i < n) {
            const c = svg.charCodeAt(i);
            if (isXmlWhitespace(c) || c === 62) break;
            if (c === 47 && i + 1 < n && svg.charCodeAt(i + 1) === 62) break;
            i += 1;
          }
          out += svg.slice(unqStart, i);
        }
      }
      continue;
    }

    // Stray `<` in text content: emit literally and advance by 1.
    out += "<";
    i += 1;
  }

  return out;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Tolerant byte-wise percent decoder: decodes valid `%XX` hex octets into
 * UTF-8 while preserving stray `%` characters (such as `width="100%"`).
 */
function tolerantPercentDecodeUtf8(raw: string): string {
  if (!raw.includes("%")) return raw;
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 37 && i + 2 < raw.length) {
      const hi = hexNibble(raw.charCodeAt(i + 1));
      const lo = hexNibble(raw.charCodeAt(i + 2));
      if (hi !== -1 && lo !== -1) {
        bytes.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    const cp = raw.codePointAt(i)!;
    if (cp < 0x80) {
      bytes.push(cp);
    } else {
      for (const b of encoder.encode(String.fromCodePoint(cp))) bytes.push(b);
      if (cp > 0xffff) i += 1;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

function base64ToUtf8(b64: string): string | null {
  try {
    const normalized = b64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const binary = atob(normalized + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Remove credentials from URLs embedded in SVG style values (`markerSvg`,
 * `fillPatternSvg`), supporting standalone HTTP(S) URLs, `data:image/svg+xml`
 * data URLs (percent-encoded and base64, including nested data URLs), XML
 * attributes, text nodes, CDATA, and inline `<style>` blocks.
 */
function redactSvgCredentials(svg: string, depth = 0): string {
  const trimmed = svg.trim();
  if (!trimmed) return svg;
  // 1. Inline SVG data URLs (`data:image/svg+xml,...` or `;base64,...`).
  const dataMatch = SVG_DATA_URL_RE.exec(trimmed);
  if (dataMatch) {
    const [, header, payload] = dataMatch;
    // Tolerantly percent-decode the data-URL body before selecting the base64
    // or XML path so percent-encoded base64 (`%2F`, `%3D`) and payloads with
    // stray percent signs (`width="100%"`) both decode cleanly.
    const percentDecoded = tolerantPercentDecodeUtf8(payload);
    if (/;base64\b/i.test(header)) {
      const decoded = base64ToUtf8(percentDecoded);
      // Fail closed when a base64 SVG data URL cannot be decoded so
      // uninspectable payloads never pass credentials through unchanged.
      if (decoded === null) return "";
      const redacted = redactSvgMarkup(decoded, depth);
      if (redacted === decoded) return svg;
      return `${header},${utf8ToBase64(redacted)}`;
    }
    const redacted = redactSvgMarkup(percentDecoded, depth);
    if (redacted === percentDecoded) return svg;
    return `${header},${encodeURIComponent(redacted)}`;
  }
  // 2. Standalone image URLs (plain HTTP(S), without SVG XML markup).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/[\s<>]/.test(trimmed)) {
    return redactUrlCredentials(svg);
  }
  // 3. Raw SVG XML markup.
  return redactSvgMarkup(svg, depth);
}

function redactStyleSvgFields<T extends { markerSvg?: string; fillPatternSvg?: string }>(
  style: T,
  basePath: string,
  accumulator: RedactionAccumulator,
): T {
  let nextStyle: T | null = null;
  for (const svgField of ["markerSvg", "fillPatternSvg"] as const) {
    const rawSvg = style[svgField];
    if (typeof rawSvg !== "string" || !rawSvg) continue;
    const redactedSvg = redactSvgCredentials(rawSvg);
    if (redactedSvg !== rawSvg) {
      recordRedaction(accumulator, `${basePath}.${svgField}`, rawSvg);
      nextStyle = { ...(nextStyle ?? style), [svgField]: redactedSvg };
    }
  }
  return nextStyle ?? style;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Standard GeoJSON payload keys preserved verbatim on layer GeoJSON payloads
 * (`layer.source`, `layer.source.data`, `layer.metadata.embeddedGeoJSON`) so
 * feature attributes and geometries are not mutated; non-standard extra keys
 * attached to the GeoJSON payload object are still swept for credentials.
 */
const GEOJSON_DATA_KEYS = new Set([
  "type",
  "features",
  "geometry",
  "properties",
  "id",
  "bbox",
  "crs",
  "geometries",
  "coordinates",
]);

function isGeoJsonPayload(value: Record<string, unknown>): boolean {
  return (
    value.type === "FeatureCollection" ||
    value.type === "Feature" ||
    value.type === "GeometryCollection"
  );
}

/**
 * Return a detached GeoJSON payload with non-standard extra keys (including on
 * individual Feature entries) swept for credentials while preserving standard
 * GeoJSON fields (including user feature `properties`) verbatim, matching the
 * treatment of top-level `layer.geojson`.
 */
function redactGeoJsonPayload(
  value: Record<string, unknown>,
  path: string,
  accumulator: RedactionAccumulator,
  depth: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (key === "__proto__") continue;
    const nestedPath = path ? `${path}.${key}` : key;
    if (key === "features" && Array.isArray(nested)) {
      if (depth >= MAX_REDACT_DEPTH) {
        result[key] = [];
      } else {
        result[key] = nested.map((item, idx) =>
          isPlainObject(item)
            ? redactGeoJsonPayload(item, `${nestedPath}[${idx}]`, accumulator, depth + 1)
            : structuredClone(item),
        );
      }
      continue;
    }
    if (GEOJSON_DATA_KEYS.has(key)) {
      result[key] = structuredClone(nested);
      continue;
    }
    if (isCredentialFieldName(key)) {
      recordRedaction(accumulator, nestedPath, nested);
      continue;
    }
    result[key] = redactConfigurationValue(nested, nestedPath, accumulator, depth + 1);
  }
  return result;
}

function isCoordinateTree(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "number") return true;
  return Array.isArray(value) && value.every((item) => isCoordinateTree(item, depth + 1));
}

function redactLayerConfigField(
  field: "source" | "metadata",
  value: unknown,
  path: string,
  accumulator: RedactionAccumulator,
): unknown {
  if (!isPlainObject(value)) {
    return redactConfigurationValue(value, path, accumulator, 0);
  }
  if (field === "source" && isGeoJsonPayload(value)) {
    return redactGeoJsonPayload(value, path, accumulator, 0);
  }
  if (field === "source" && isPlainObject(value.data) && isGeoJsonPayload(value.data)) {
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== "data") rest[k] = v;
    }
    const swept = redactConfigurationValue(rest, path, accumulator, 0) as Record<string, unknown>;
    swept.data = redactGeoJsonPayload(value.data, `${path}.data`, accumulator, 1);
    return swept;
  }
  if (
    field === "metadata" &&
    isPlainObject(value.embeddedGeoJSON) &&
    isGeoJsonPayload(value.embeddedGeoJSON)
  ) {
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== "embeddedGeoJSON") rest[k] = v;
    }
    const swept = redactConfigurationValue(rest, path, accumulator, 0) as Record<string, unknown>;
    swept.embeddedGeoJSON = redactGeoJsonPayload(
      value.embeddedGeoJSON,
      `${path}.embeddedGeoJSON`,
      accumulator,
      1,
    );
    return swept;
  }
  return redactConfigurationValue(value, path, accumulator, 0);
}

function redactConfigurationValue(
  value: unknown,
  path: string,
  accumulator: RedactionAccumulator,
  depth = 0,
): unknown {
  if (depth >= MAX_REDACT_DEPTH) {
    // Fail closed. A deeply nested configuration shape is not needed to render
    // any built-in layer, and returning it unchanged would let a credential
    // bypass the invariant merely by exceeding the traversal cap.
    recordRedaction(accumulator, path, value);
    return undefined;
  }
  if (typeof value === "string") {
    const redacted = redactUrlCredentials(value);
    if (redacted !== value) {
      recordRedaction(accumulator, path, value);
    }
    return redacted;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      redactConfigurationValue(item, `${path}[${index}]`, accumulator, depth + 1),
    );
  }
  if (!isPlainObject(value)) return value;

  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (key === "coordinates" && Array.isArray(nested) && isCoordinateTree(nested)) {
      result[key] = structuredClone(nested);
      continue;
    }
    const nestedPath = path ? `${path}.${key}` : key;
    const normalizedKey = normalizeCredentialName(key);
    if (
      (normalizedKey === "requestheaders" || normalizedKey === "headers") &&
      isPlainObject(nested)
    ) {
      // `Bearer ${TOKEN}` names a variable instead of carrying a secret, so it
      // survives; any other header value is dropped. Mirrors `_redact_config`
      // in python/src/geolibre/project/credentials.py.
      const kept: Record<string, string> = {};
      const removed: Record<string, unknown> = {};
      for (const [name, headerValue] of Object.entries(nested)) {
        if (typeof headerValue === "string" && isHeaderReferenceOnly(headerValue)) {
          kept[name] = headerValue;
        } else {
          removed[name] = headerValue;
        }
      }
      if (Object.keys(removed).length > 0) recordRedaction(accumulator, nestedPath, removed);
      if (Object.keys(kept).length > 0) result[key] = kept;
      continue;
    }
    if (key === "__proto__") {
      continue;
    }
    if (isCredentialFieldName(key)) {
      recordRedaction(accumulator, nestedPath, nested);
      continue;
    }
    result[key] = redactConfigurationValue(nested, nestedPath, accumulator, depth + 1);
  }
  return result;
}

function countLeafValues(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((count, item) => count + countLeafValues(item), 0);
  if (isPlainObject(value)) {
    return Object.values(value).reduce(
      (count: number, nested) => count + countLeafValues(nested),
      0,
    );
  }
  return 1;
}

/**
 * Settings keys that registry-listed external plugins declared publishable,
 * keyed by plugin id. `null` keeps the whole blob. Populated at runtime by the
 * host from the curated plugin registry, never from the project file itself,
 * so a project cannot vouch for its own state. The Python mirror in
 * `python/src/geolibre/project/credentials.py` only knows the static built-in list, so a
 * project redacted there still drops these plugins' state.
 */
const registryPublishableSettings = new Map<string, readonly string[] | null>();

/**
 * Replace the registry-declared publishable plugin settings.
 *
 * Built-in ids in {@link PUBLISHABLE_PLUGIN_SETTINGS} always win, so a registry
 * entry cannot widen a first-party plugin's allowlist.
 *
 * @param entries Plugin ids mapped to the settings keys to keep, or `null` to
 *   keep the whole blob. Ids that declare nothing should be omitted.
 */
export function setRegistryPublishableSettings(
  entries: Iterable<readonly [string, readonly string[] | null]>,
): void {
  registryPublishableSettings.clear();
  for (const [id, keys] of entries) {
    if (Object.prototype.hasOwnProperty.call(PUBLISHABLE_PLUGIN_SETTINGS, id)) continue;
    registryPublishableSettings.set(id, keys);
  }
}

/**
 * Look up the publishable settings for a plugin id.
 *
 * @param id Plugin id.
 * @returns `undefined` when nothing is publishable, `null` to keep the whole
 *   blob, otherwise the list of keys to keep.
 */
function publishableSettingsFor(id: string): readonly string[] | null | undefined {
  if (Object.prototype.hasOwnProperty.call(PUBLISHABLE_PLUGIN_SETTINGS, id)) {
    return PUBLISHABLE_PLUGIN_SETTINGS[id];
  }
  return registryPublishableSettings.get(id);
}

/**
 * Return a detached project safe for any external egress.
 *
 * Environment variables and geocoder keys are always removed. Layer
 * configuration is recursively scrubbed for credential fields and credential
 * URL parameters. Plugin settings are omitted wholesale because external
 * plugins can persist arbitrary shapes; retaining unknown state cannot provide
 * a no-secret guarantee. The first-party map controls in
 * {@link PUBLISHABLE_PLUGIN_SETTINGS} are the exception: their state is known
 * and carries no credentials, and dropping it stripped the legend, colorbar,
 * and swipe from the exported map. Manifest URLs, activation, and control
 * positions stay intact so recipients can still load and configure the plugin
 * themselves. A registry-listed external plugin can opt in through the
 * `publishableSettings` field of its registry entry (see
 * {@link setRegistryPublishableSettings}); what it keeps is still swept below.
 */
export function redactProjectCredentials(project: GeoLibreProject): CredentialRedactionResult {
  const accumulator: RedactionAccumulator = {
    paths: [],
    fingerprints: [],
    count: 0,
    unfingerprintable: false,
  };
  const basemapStyleUrl =
    typeof project.basemapStyleUrl === "string"
      ? redactUrlCredentials(project.basemapStyleUrl)
      : project.basemapStyleUrl;
  if (basemapStyleUrl !== project.basemapStyleUrl) {
    recordRedaction(accumulator, "basemapStyleUrl", project.basemapStyleUrl);
  }
  let overviewMap = project.overviewMap;
  if (overviewMap && typeof overviewMap.basemapStyleUrl === "string") {
    const redactedOverviewBasemap = redactUrlCredentials(overviewMap.basemapStyleUrl);
    if (redactedOverviewBasemap !== overviewMap.basemapStyleUrl) {
      recordRedaction(accumulator, "overviewMap.basemapStyleUrl", overviewMap.basemapStyleUrl);
      overviewMap = { ...overviewMap, basemapStyleUrl: redactedOverviewBasemap };
    }
  }
  const geocoding = project.preferences?.geocoding
    ? { ...project.preferences.geocoding, apiKeys: {} }
    : project.preferences?.geocoding;
  if (geocoding) {
    for (const field of ["forwardEndpoint", "reverseEndpoint"] as const) {
      const endpoint = geocoding[field];
      if (typeof endpoint !== "string") continue;
      const redacted = redactUrlCredentials(endpoint);
      if (redacted !== endpoint) {
        geocoding[field] = redacted;
        recordRedaction(accumulator, `preferences.geocoding.${field}`, endpoint);
      }
    }
    if ("locators" in geocoding && geocoding.locators !== undefined) {
      geocoding.locators = redactConfigurationValue(
        geocoding.locators,
        "preferences.geocoding.locators",
        accumulator,
      ) as typeof geocoding.locators;
    }
  }
  // The Mapbox-only style is a URL like the shared basemap and can carry an
  // access token; sweep it the same way so the save prompt counts it and a
  // "strip" choice actually removes it.
  const mapboxStyleUrl = project.preferences?.map?.mapboxStyleUrl;
  const redactedMapboxStyleUrl =
    typeof mapboxStyleUrl === "string" ? redactUrlCredentials(mapboxStyleUrl) : mapboxStyleUrl;
  if (redactedMapboxStyleUrl !== mapboxStyleUrl) {
    recordRedaction(accumulator, "preferences.map.mapboxStyleUrl", mapboxStyleUrl);
  }
  // The terrain DEM is a URL too, and a signed or keyed one would leak with it.
  const terrainSource = project.preferences?.map?.terrainSource;
  const redactedTerrainSource =
    typeof terrainSource === "string" ? redactUrlCredentials(terrainSource) : terrainSource;
  if (redactedTerrainSource !== terrainSource) {
    recordRedaction(accumulator, "preferences.map.terrainSource", terrainSource);
  }
  const preferences = project.preferences
    ? {
        ...project.preferences,
        // Only rows explicitly marked non-secret travel; everything else is
        // treated as a credential.
        environmentVariables: (project.preferences.environmentVariables ?? []).filter(
          (variable) => variable.secret === false,
        ),
        geocoding,
        ...(redactedMapboxStyleUrl !== mapboxStyleUrl || redactedTerrainSource !== terrainSource
          ? {
              map: {
                ...project.preferences.map,
                mapboxStyleUrl: redactedMapboxStyleUrl,
                terrainSource: redactedTerrainSource,
              },
            }
          : {}),
      }
    : project.preferences;
  // A secret row with an empty value carries nothing (desktop keeps the value
  // in the keychain), so it must not count toward the save prompt. A populated
  // row with no name still needs an explicit keep/strip choice.
  const populatedEnvironmentVariables =
    project.preferences?.environmentVariables?.filter(
      (variable) => variable.secret !== false && variable.value !== "",
    ) ?? [];
  if (populatedEnvironmentVariables.length > 0) {
    recordRedaction(
      accumulator,
      "preferences.environmentVariables",
      populatedEnvironmentVariables,
      populatedEnvironmentVariables.length,
    );
  }
  const geocodingApiKeys = project.preferences?.geocoding?.apiKeys ?? {};
  if (Object.keys(geocodingApiKeys).length > 0) {
    recordRedaction(
      accumulator,
      "preferences.geocoding.apiKeys",
      geocodingApiKeys,
      Object.keys(geocodingApiKeys).length,
    );
  }

  const layers = (project.layers ?? []).map((layer, index) => {
    // `export: false` strips the feature data this project *carries* — the
    // inline `geojson` and the `embeddedGeoJSON` snapshot. It deliberately
    // leaves `source`/`connection` alone, so a layer that fetches live (WFS,
    // ArcGIS FeatureServer, a remote GeoJSON or tile URL) still travels with a
    // reachable URL and re-fetches the same data when the shared project is
    // opened. Stripping those would ship a layer that cannot render at all;
    // whether that is the right trade is tracked in the docs' caveat.
    const isNoExport = layer.capabilities?.export === false;
    const cleanMetadata = redactLayerConfigField(
      "metadata",
      layer.metadata,
      `layers[${index}].metadata`,
      accumulator,
    ) as Record<string, unknown>;
    if (isNoExport && "embeddedGeoJSON" in cleanMetadata) {
      delete cleanMetadata.embeddedGeoJSON;
    }
    const cleanDescriptiveMetadata = layer.descriptiveMetadata
      ? {
          ...layer.descriptiveMetadata,
          ...(Array.isArray(layer.descriptiveMetadata.links)
            ? {
                links: layer.descriptiveMetadata.links.map((link, linkIndex) => {
                  if (!link || typeof link.href !== "string") return link;
                  const redactedHref = redactUrlCredentials(link.href);
                  if (redactedHref === link.href) return link;
                  recordRedaction(
                    accumulator,
                    `layers[${index}].descriptiveMetadata.links[${linkIndex}].href`,
                    link.href,
                  );
                  return { ...link, href: redactedHref };
                }),
              }
            : {}),
        }
      : undefined;
    const cleanStyle = layer.style
      ? redactStyleSvgFields(layer.style, `layers[${index}].style`, accumulator)
      : layer.style;
    return {
      ...layer,
      ...(isNoExport ? { geojson: undefined } : {}),
      ...(cleanStyle !== layer.style ? { style: cleanStyle } : {}),
      source: redactLayerConfigField(
        "source",
        layer.source,
        `layers[${index}].source`,
        accumulator,
      ) as Record<string, unknown>,
      metadata: cleanMetadata,
      ...(cleanDescriptiveMetadata ? { descriptiveMetadata: cleanDescriptiveMetadata } : {}),
      ...(typeof layer.sourcePath === "string"
        ? {
            sourcePath: redactConfigurationValue(
              layer.sourcePath,
              `layers[${index}].sourcePath`,
              accumulator,
            ) as string,
          }
        : {}),
      // `connection.lastError` is free-form text taken from a caught error, and a
      // refresh path that words it as `Failed to fetch ${url}` would carry the
      // request's credential parameters. Sweeping it costs nothing and keeps the
      // no-secret guarantee from depending on how an error message is phrased.
      ...(layer.connection
        ? {
            connection: redactConfigurationValue(
              layer.connection,
              `layers[${index}].connection`,
              accumulator,
            ) as LayerConnection,
          }
        : {}),
      ...(layer.streaming
        ? {
            streaming: redactConfigurationValue(
              layer.streaming,
              `layers[${index}].streaming`,
              accumulator,
            ) as typeof layer.streaming,
          }
        : {}),
      ...(layer.derivation
        ? {
            derivation: redactConfigurationValue(
              layer.derivation,
              `layers[${index}].derivation`,
              accumulator,
            ) as typeof layer.derivation,
          }
        : {}),
    };
  });

  let plugins = project.plugins;
  if (plugins) {
    const manifestUrls = plugins.manifestUrls.map((url, index) => {
      const redacted = redactUrlCredentials(url);
      if (redacted !== url) {
        recordRedaction(accumulator, `plugins.manifestUrls[${index}]`, url);
      }
      return redacted;
    });
    const settings = plugins.settings ?? {};
    const kept: Record<string, unknown> = {};
    const dropped: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(settings)) {
      const allowed = publishableSettingsFor(id);
      if (allowed === undefined) {
        dropped[id] = value;
        continue;
      }
      if (allowed === null) {
        kept[id] = value;
        continue;
      }
      // An unexpected shape is dropped rather than passed through.
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        dropped[id] = value;
        continue;
      }
      const subset: Record<string, unknown> = {};
      const rest: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (allowed.includes(key)) subset[key] = item;
        else rest[key] = item;
      }
      if (Object.keys(subset).length > 0) kept[id] = subset;
      if (Object.keys(rest).length > 0) dropped[id] = rest;
    }
    if (Object.keys(dropped).length > 0) {
      recordRedaction(accumulator, "plugins.settings", dropped, countLeafValues(dropped));
    }
    // What survives is still swept by the same pass layer configuration gets,
    // so a credentialed URL inside a kept blob is scrubbed rather than trusted.
    plugins = {
      ...plugins,
      manifestUrls,
      settings: redactConfigurationValue(kept, "plugins.settings", accumulator) as Record<
        string,
        unknown
      >,
    };
  }

  let styles = project.styles;
  if (isPlainObject(styles)) {
    let changed = false;
    const nextStyles: Record<string, LayerStyle> = {};
    for (const [styleId, entry] of Object.entries(styles)) {
      if (styleId === "__proto__") continue;
      if (isPlainObject(entry)) {
        const cleanEntry = redactStyleSvgFields(entry, `styles.${styleId}`, accumulator);
        if (cleanEntry !== entry) changed = true;
        nextStyles[styleId] = cleanEntry as LayerStyle;
      } else {
        nextStyles[styleId] = entry as LayerStyle;
      }
    }
    if (changed) styles = nextStyles;
  }

  let styleLibrary = project.styleLibrary;
  if (Array.isArray(styleLibrary)) {
    let changed = false;
    const nextLibrary = styleLibrary.map((entry, entryIndex) => {
      if (!entry?.style) return entry;
      const cleanStyle = redactStyleSvgFields(
        entry.style,
        `styleLibrary[${entryIndex}].style`,
        accumulator,
      );
      if (cleanStyle === entry.style) return entry;
      changed = true;
      return { ...entry, style: cleanStyle };
    });
    if (changed) styleLibrary = nextLibrary;
  }

  return {
    project: {
      // Remaining project-level fields are structural/user content with no
      // current credential-bearing schema. Add explicit handling above when a
      // future field (for example a processing parameter) accepts credentials.
      ...project,
      basemapStyleUrl,
      ...(overviewMap ? { overviewMap } : {}),
      ...(styles ? { styles } : {}),
      ...(styleLibrary ? { styleLibrary } : {}),
      ...(preferences ? { preferences } : {}),
      layers,
      ...(plugins ? { plugins } : {}),
      ...(project.storymap
        ? {
            storymap: redactConfigurationValue(
              project.storymap,
              "storymap",
              accumulator,
            ) as typeof project.storymap,
          }
        : {}),
      ...(project.models
        ? {
            models: redactConfigurationValue(
              project.models,
              "models",
              accumulator,
            ) as typeof project.models,
          }
        : {}),
      ...(project.processingHistory
        ? {
            processingHistory: redactConfigurationValue(
              project.processingHistory,
              "processingHistory",
              accumulator,
            ) as typeof project.processingHistory,
          }
        : {}),
      ...(project.obia
        ? {
            obia: redactConfigurationValue(
              project.obia,
              "obia",
              accumulator,
            ) as typeof project.obia,
          }
        : {}),
      ...(project.appParameters
        ? {
            appParameters: redactConfigurationValue(
              project.appParameters,
              "appParameters",
              accumulator,
            ) as typeof project.appParameters,
          }
        : {}),
      ...(project.metadata
        ? {
            metadata: redactConfigurationValue(project.metadata, "metadata", accumulator) as Record<
              string,
              unknown
            >,
          }
        : {}),
    },
    redactedPaths: [...new Set(accumulator.paths)],
    redactedFingerprints: [...new Set(accumulator.fingerprints)],
    hasUnfingerprintableCredential: accumulator.unfingerprintable,
    redactedCount: accumulator.count,
  };
}

/**
 * Remove credentials from a single configuration value (a layer `source`,
 * `metadata`, or `sourcePath`) with the same rules the project redaction pass
 * applies to layer configuration: credential-named fields and non-reference
 * header values are dropped, and credential URL parameters are stripped from
 * every URL-shaped string.
 *
 * @param value - The configuration value to scrub. Not mutated.
 * @returns A detached, redacted copy.
 */
export function redactConfigurationCredentials<T>(value: T): T {
  const accumulator: RedactionAccumulator = {
    paths: [],
    fingerprints: [],
    count: 0,
    unfingerprintable: false,
  };
  return redactConfigurationValue(value, "", accumulator) as T;
}

/** Convenience wrapper for callers that only need the safe project. */
export function redactCredentials(project: GeoLibreProject): GeoLibreProject {
  return redactProjectCredentials(project).project;
}
