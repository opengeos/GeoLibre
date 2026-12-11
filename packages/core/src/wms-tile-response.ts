// Validation and error extraction for WMS GetMap tile responses.
//
// WMS servers routinely return HTTP 200 OK with an XML `ServiceExceptionReport`
// body (and UMN MapServer behind a reverse proxy such as Squid can even serve a
// cached `ServiceExceptionReport` under `Content-Type: image/png` when writing
// the output image failed mid-response). Passing those bytes straight to
// `createImageBitmap` yields an opaque browser `EncodingError` ("The image
// could not be decoded") with no server detail and no retry.

const PERMANENT_WMS_EXCEPTION_CODES = new Set([
  "layernotdefined",
  "stylenotdefined",
  "invalidsrs",
  "invalidcrs",
  "invalidformat",
  "invaliddimensionvalue",
  "missingdimensionvalue",
  "operationnotsupported",
  "invalidpoint",
  "layernotqueryable",
]);

const MAX_SNIPPET_BYTES = 4096;
const MAX_MESSAGE_LENGTH = 300;

export interface WmsServiceExceptionInfo {
  code?: string;
  message: string;
}

function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function hasPngIendTrailer(bytes: Uint8Array): boolean {
  // Every complete PNG ends with a 12-byte IEND chunk (length 0 + "IEND" + CRC).
  // Scanning the final 32 bytes tolerates rare trailing padding while still
  // rejecting truncated streams.
  const start = Math.max(8, bytes.length - 32);
  const end = bytes.length - 4;
  for (let i = start; i <= end; i += 1) {
    if (
      bytes[i] === 0x49 &&
      bytes[i + 1] === 0x45 &&
      bytes[i + 2] === 0x4e &&
      bytes[i + 3] === 0x44
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `bytes` begins with a raster image format signature MapLibre can
 * decode (PNG with an IEND trailer, JPEG, GIF, WebP, BMP, TIFF, AVIF/HEIF).
 *
 * Returns `false` for XML `ServiceExceptionReport` payloads, HTML proxy error
 * pages, and truncated PNGs even when the HTTP response declared `image/png`.
 */
export function looksLikeImageBytes(data: ArrayBuffer | Uint8Array): boolean {
  const bytes = toUint8Array(data);
  if (bytes.length < 4) return false;

  // PNG: 89 50 4E 47 0D 0A 1A 0A ... IEND
  if (
    bytes.length >= 20 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return hasPngIendTrailer(bytes);
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 16 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }

  // GIF87a / GIF89a
  if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
    return true;
  }

  // WebP: RIFF....WEBP
  if (bytes.length >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
    return true;
  }

  // BMP: BM
  if (bytes.length >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }

  // TIFF: II*\0 or MM\0*
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return true;
  }

  // AVIF / HEIF ISO BMFF container: ....ftyp<brand>
  if (
    bytes.length >= 12 &&
    matchesAscii(bytes, 4, "ftyp") &&
    ["avif", "avis", "heic", "heix", "mif1"].some((brand) => matchesAscii(bytes, 8, brand))
  ) {
    return true;
  }

  // ICO / CUR: 00 00 01 00 or 00 00 02 00 with at least one image entry
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00 &&
    (bytes[4] !== 0x00 || bytes[5] !== 0x00)
  ) {
    return true;
  }

  // JPEG 2000: JP2 signature box (00 00 00 0C 6A 50 20 20 0D 0A 87 0A) or J2K codestream (FF 4F FF 51)
  if (
    (bytes.length >= 12 &&
      bytes[0] === 0x00 &&
      bytes[1] === 0x00 &&
      bytes[2] === 0x00 &&
      bytes[3] === 0x0c &&
      bytes[4] === 0x6a &&
      bytes[5] === 0x50 &&
      bytes[6] === 0x20 &&
      bytes[7] === 0x20 &&
      bytes[8] === 0x0d &&
      bytes[9] === 0x0a &&
      bytes[10] === 0x87 &&
      bytes[11] === 0x0a) ||
    (bytes.length >= 4 &&
      bytes[0] === 0xff &&
      bytes[1] === 0x4f &&
      bytes[2] === 0xff &&
      bytes[3] === 0x51)
  ) {
    return true;
  }

  return false;
}

function decodeSnippet(data: ArrayBuffer | Uint8Array): string {
  const bytes = toUint8Array(data);
  const slice = bytes.byteLength > MAX_SNIPPET_BYTES ? bytes.subarray(0, MAX_SNIPPET_BYTES) : bytes;
  return new TextDecoder("utf-8", { fatal: false }).decode(slice);
}

function cleanXmlText(raw: string): string {
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return unwrapped
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateMessage(message: string): string {
  return message.length > MAX_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : message;
}

/**
 * Extracts a WMS `ServiceException` or OWS `ExceptionText` from a non-image
 * GetMap response, even when MapServer prepended a stray `Content-Type:` line
 * ahead of the XML declaration.
 */
export function extractWmsServiceException(
  data: ArrayBuffer | Uint8Array,
): WmsServiceExceptionInfo | null {
  const text = decodeSnippet(data);
  if (
    !/<(?:[\w-]+:)?(?:ServiceExceptionReport|ServiceException|ExceptionReport|ExceptionText)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  const tagMatch =
    /<(?:[\w-]+:)?(ServiceException|ExceptionText)\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?\1>/i.exec(
      text,
    );
  const parentCodeMatch =
    /<(?:[\w-]+:)?Exception\b[^>]*\bexceptionCode\s*=\s*["']([^"']+)["']/i.exec(text);
  const attrCodeMatch = tagMatch
    ? /\b(?:code|exceptionCode)\s*=\s*["']([^"']+)["']/i.exec(tagMatch[2])
    : /\b(?:code|exceptionCode)\s*=\s*["']([^"']+)["']/i.exec(text);
  const code = (attrCodeMatch?.[1] ?? parentCodeMatch?.[1])?.trim() || undefined;
  const message = tagMatch ? cleanXmlText(tagMatch[3]) : "";

  return {
    ...(code ? { code } : {}),
    message: message || code || "WMS service exception",
  };
}

/**
 * True when the WMS exception reports a permanent client parameter error
 * (unknown layer, unsupported CRS/format) that retrying with cache bypass
 * cannot fix.
 */
export function isPermanentWmsException(data: ArrayBuffer | Uint8Array): boolean {
  const info = extractWmsServiceException(data);
  if (!info?.code) return false;
  return PERMANENT_WMS_EXCEPTION_CODES.has(info.code.toLowerCase());
}

function looksLikePrintableText(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 128);
  if (limit === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < limit; i += 1) {
    const b = bytes[i];
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) controlCount += 1;
  }
  return controlCount / limit < 0.1;
}

function formatDecodeError(error: unknown): string | null {
  if (!error) return null;
  if (typeof error === "string") return error.trim() || null;
  if (typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown };
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : "";
    const message =
      typeof record.message === "string" && record.message.trim() ? record.message.trim() : "";
    if (name && message && !message.startsWith(name)) return `${name}: ${message}`;
    if (message) return message;
    if (name) return name;
  }
  return null;
}

/**
 * Produces a concise, readable error message for a WMS GetMap response whose
 * body is not a decodable raster image.
 */
export function describeWmsTileFailure(
  data: ArrayBuffer | Uint8Array,
  decodeError?: unknown,
): string {
  const exception = extractWmsServiceException(data);
  if (exception) {
    const detail =
      exception.code && !exception.message.toLowerCase().includes(exception.code.toLowerCase())
        ? `${exception.code}: ${exception.message}`
        : exception.message;
    return `WMS GetMap error: ${truncateMessage(detail)}`;
  }

  const bytes = toUint8Array(data);
  if (looksLikePrintableText(bytes)) {
    const collapsed = decodeSnippet(bytes).replace(/\s+/g, " ").trim();
    if (collapsed) {
      return `WMS GetMap returned no image: ${truncateMessage(collapsed)}`;
    }
  }

  const reason = formatDecodeError(decodeError);
  return reason
    ? `WMS GetMap returned an unreadable image (${truncateMessage(reason)})`
    : "WMS GetMap returned an unreadable image";
}
