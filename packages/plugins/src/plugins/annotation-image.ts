import { isSafePopupUrl } from "@geolibre/core";

/**
 * Helpers for custom local image uploads (SVG, PNG, JPEG, GIF) used by Pin
 * marker and Placed image annotations in the Elements panel.
 */

/** Longest side in pixels for custom Pin marker icons stored in project JSON. */
export const PIN_ICON_MAX_SIDE = 256;

/** Longest side in pixels for Placed image annotations stored in project JSON. */
export const PLACED_IMAGE_MAX_SIDE = 1024;

/** Largest SVG file accepted for annotation icons and placed images. */
export const ANNOTATION_SVG_MAX_BYTES = 512 * 1024;

/** Largest raw raster file accepted before client-side downscaling. */
export const ANNOTATION_RASTER_MAX_BYTES = 10 * 1024 * 1024;

/** Maximum decoded pixel count (width * height) accepted before canvas draw. */
export const ANNOTATION_RASTER_MAX_PIXELS = 50_000_000;

/**
 * Maximum byte size for preserving a GIF verbatim as a `data:image/gif` URL so
 * small animated GIF icons keep animating; larger GIFs are downscaled to PNG.
 */
export const ANNOTATION_GIF_PRESERVE_MAX_BYTES = 512 * 1024;

/** Accepted extensions and MIME types for annotation image pickers. */
export const ANNOTATION_IMAGE_ACCEPT =
  ".svg,.png,.jpg,.jpeg,.gif,image/svg+xml,image/png,image/jpeg,image/gif";

/** Supported annotation image kinds. */
export type AnnotationImageKind = "svg" | "png" | "jpeg" | "gif";

const INLINE_SVG_DATA_URL = /^data:image\/svg\+xml(?:;charset=utf-8)?(?:;base64)?,/i;
const SAFE_DATA_RASTER_HREF = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i;
const DISALLOWED_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "set",
  "animate",
  "animatemotion",
  "animatetransform",
]);

/**
 * Classify a picked image file by MIME type, falling back to its filename
 * extension when the browser reports an empty MIME type (common for SVG).
 */
export function annotationImageKind(name: string, type: string): AnnotationImageKind | null {
  const mime = type.toLowerCase().trim();
  if (mime === "image/svg+xml") return "svg";
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpeg";
  if (mime === "image/gif") return "gif";
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (extension === "svg") return "svg";
  if (extension === "png") return "png";
  if (extension === "jpg" || extension === "jpeg") return "jpeg";
  if (extension === "gif") return "gif";
  return null;
}

/**
 * Compute downscaled dimensions capped at `maxSide` while preserving aspect
 * ratio. Never scales small images up.
 */
export function annotationImageTargetSize(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } {
  const safeW = Number.isFinite(width) && width > 0 ? width : maxSide;
  const safeH = Number.isFinite(height) && height > 0 ? height : maxSide;
  const longest = Math.max(safeW, safeH);
  const scale = longest > maxSide ? maxSide / longest : 1;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Clamp a numeric icon size to `[min, max]`, falling back to `fallback` when
 * the value is missing or not finite.
 */
export function clampAnnotationIconSize(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * Extract a clean display title from a local filename by dropping its extension.
 */
export function titleFromImageFileName(name: string): string {
  const base = name
    .replace(/^.*[\\/]/, "")
    .replace(/\.[^.]+$/, "")
    .trim();
  return base;
}

/**
 * Whether a URL is safe to render inside an annotation `<img>` element.
 * Allows `http(s):`, inline base64 raster `data:image/*` URLs, and inline
 * `data:image/svg+xml` URLs (which browsers sandbox inside `<img>` without
 * executing scripts). Callers must only place the returned value in `img.src`,
 * never in `innerHTML` or navigation links.
 */
export function isSafeAnnotationImageUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isSafePopupUrl(trimmed, true)) return true;
  return INLINE_SVG_DATA_URL.test(trimmed);
}

/** Whether a string is an inline `data:image/svg+xml` URL. */
export function isSvgDataUrl(value: string): boolean {
  return INLINE_SVG_DATA_URL.test(value.trim());
}

const NORMALIZED_IMAGE_URL_CACHE_MAX = 128;
const normalizedImageUrlCache = new Map<string, string | null>();

function percentDecodeBytes(input: string): Uint8Array {
  const out: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x25 && i + 2 < input.length) {
      const hex = input.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else {
      const cp = input.codePointAt(i)!;
      const char = String.fromCodePoint(cp);
      if (cp > 0xffff) i += 1;
      for (const b of encoder.encode(char)) out.push(b);
    }
  }
  return Uint8Array.from(out);
}

function decodeSvgDataUrlPayload(dataUrl: string): string | null {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const payload = dataUrl.slice(commaIdx + 1);
  if (payload.length > ANNOTATION_SVG_MAX_BYTES * 3) return null;
  try {
    const percentDecodedBytes = percentDecodeBytes(payload);
    if (header.includes(";base64")) {
      if (typeof atob !== "function") return null;
      const decodedText = new TextDecoder("utf-8", { fatal: false }).decode(percentDecodedBytes);
      const compact = decodedText.replace(/\s+/g, "");
      if (compact.length > Math.ceil((ANNOTATION_SVG_MAX_BYTES * 4) / 3) + 4) return null;
      const binary = atob(compact);
      if (binary.length > ANNOTATION_SVG_MAX_BYTES) return null;
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    if (percentDecodedBytes.length > ANNOTATION_SVG_MAX_BYTES) return null;
    return new TextDecoder("utf-8", { fatal: false }).decode(percentDecodedBytes);
  } catch {
    return null;
  }
}

/**
 * Validate an annotation image URL and sanitize any inline SVG data URL so
 * typed, pasted, or imported SVG data URLs satisfy the same sanitization
 * guarantee as uploaded SVG files. Results for SVG data URLs are memoized in
 * a bounded cache so frequent map marker syncs do not re-parse unchanged SVGs.
 */
export function normalizeAnnotationImageUrl(value: unknown): string | null {
  if (!isSafeAnnotationImageUrl(value)) return null;
  const trimmed = value.trim();
  if (!isSvgDataUrl(trimmed)) return trimmed;
  if (trimmed.length > ANNOTATION_SVG_MAX_BYTES * 3 + 64) return null;
  if (normalizedImageUrlCache.has(trimmed)) {
    return normalizedImageUrlCache.get(trimmed) ?? null;
  }
  const decoded = decodeSvgDataUrlPayload(trimmed);
  if (!decoded) return null;
  const sanitized = sanitizeSvgToDataUrl(decoded);
  if (typeof DOMParser !== "undefined") {
    if (normalizedImageUrlCache.size >= NORMALIZED_IMAGE_URL_CACHE_MAX) {
      const oldest = normalizedImageUrlCache.keys().next().value;
      if (oldest !== undefined) normalizedImageUrlCache.delete(oldest);
    }
    normalizedImageUrlCache.set(trimmed, sanitized);
  }
  return sanitized;
}

function sanitizeSvgStyleText(css: string): string {
  return css
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\s*\(\s*([^)]*)\s*\)/gi, (match, rawTarget: string) => {
      const unquoted = rawTarget
        .trim()
        .replace(/^(['"])(.*)\1$/, "$2")
        .trim();
      return unquoted.startsWith("#") ? match : "none";
    });
}

function sanitizeSvgNodeTree(root: Element): void {
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const el = stack.pop()!;
    const children = Array.from(el.children);
    for (const child of children) {
      const tag = (child.localName || child.tagName || "").toLowerCase();
      if (DISALLOWED_SVG_ELEMENTS.has(tag)) {
        child.remove();
        continue;
      }
      stack.push(child);
    }

    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      const rawLocal = attr.localName || name;
      const colonIdx = rawLocal.lastIndexOf(":");
      const localName = (colonIdx >= 0 ? rawLocal.slice(colonIdx + 1) : rawLocal).toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith("on") || localName.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        localName === "href" ||
        localName === "src" ||
        localName === "action" ||
        localName === "formaction"
      ) {
        if (!val.startsWith("#") && !SAFE_DATA_RASTER_HREF.test(val)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (localName === "style") {
        el.setAttribute(attr.name, sanitizeSvgStyleText(val));
      }
    }

    if ((el.localName || el.tagName || "").toLowerCase() === "style" && el.textContent) {
      el.textContent = sanitizeSvgStyleText(el.textContent);
    }
  }
}

function svgRootLocalName(root: Element): string {
  const raw = root.localName || root.tagName || "";
  const colonIdx = raw.indexOf(":");
  return (colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw).toLowerCase();
}

function hasSvgRootNamespace(root: Element): boolean {
  if (root.namespaceURI === "http://www.w3.org/2000/svg") return true;
  const rawTag = root.tagName || "";
  const colonIdx = rawTag.indexOf(":");
  const prefix = colonIdx >= 0 ? rawTag.slice(0, colonIdx) : "";
  const xmlnsAttr = prefix ? `xmlns:${prefix}` : "xmlns";
  return root.getAttribute(xmlnsAttr)?.trim() === "http://www.w3.org/2000/svg";
}

/**
 * Validate and sanitize raw SVG XML markup, returning a safe
 * `data:image/svg+xml;charset=utf-8,...` URL or `null` if invalid.
 */
export function sanitizeSvgToDataUrl(markup: string): string | null {
  const trimmed = markup.trim();
  if (!trimmed || typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return null;
  const root = doc.documentElement;
  if (!root || svgRootLocalName(root) !== "svg") {
    return null;
  }
  if (!hasSvgRootNamespace(root)) {
    return null;
  }
  const hasPrefix = (root.tagName || "").includes(":");
  if (!hasPrefix && !root.getAttribute("xmlns")?.trim()) {
    root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  sanitizeSvgNodeTree(root);
  const serialized =
    typeof XMLSerializer !== "undefined"
      ? new XMLSerializer().serializeToString(root)
      : root.outerHTML || root.toString();
  if (!serialized) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
}

async function hasGifSignature(blob: Blob): Promise<boolean> {
  if (blob.size < 6) return false;
  const bytes = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  return header === "GIF87a" || header === "GIF89a";
}

function decodeImageUrl(src: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The image could not be decoded."));
    image.src = src;
  });
}

function decodeImageBlob(file: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  return decodeImageUrl(url).finally(() => URL.revokeObjectURL(url));
}

function readBlobAsDataUrl(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data."));
    };
    reader.onerror = () => reject(new Error("Could not read image data."));
    reader.readAsDataURL(file);
  });
}

/**
 * Rasterize an inline SVG data URL to a PNG data URL (used when an uploaded
 * SVG is placed in `"extent"` mode, since WebGL `ImageSource` requires a
 * raster format for `createImageBitmap`).
 */
export async function rasterizeSvgDataUrl(
  dataUrl: string,
  maxSide: number = PLACED_IMAGE_MAX_SIDE,
): Promise<string> {
  if (!isSvgDataUrl(dataUrl)) return dataUrl;
  const image = await decodeImageUrl(dataUrl);
  const naturalW = image.naturalWidth || maxSide;
  const naturalH = image.naturalHeight || maxSide;
  // Scale SVG cleanly to fit within maxSide while giving small viewBoxes crisp pixels.
  const longest = Math.max(naturalW, naturalH);
  const targetLongest = Math.min(maxSide, Math.max(longest, 512));
  const scale = targetLongest / longest;
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("A canvas is not available.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

/**
 * Read a locally picked image file (SVG, PNG, JPEG, GIF) into a safe, compact
 * data URL suitable for storing in an annotation feature's properties.
 */
export async function readAnnotationImageFile(
  file: File,
  options: { maxSide?: number; rasterizeSvg?: boolean } = {},
): Promise<string> {
  const maxSide = options.maxSide ?? PLACED_IMAGE_MAX_SIDE;
  const kind = annotationImageKind(file.name, file.type);
  if (!kind) throw new Error("Unsupported image type.");

  if (kind === "svg") {
    if (file.size > ANNOTATION_SVG_MAX_BYTES) throw new Error("The SVG file is too large.");
    const markup = await file.text();
    const dataUrl = sanitizeSvgToDataUrl(markup);
    if (!dataUrl) throw new Error("The file is not a valid SVG image.");
    return options.rasterizeSvg ? rasterizeSvgDataUrl(dataUrl, maxSide) : dataUrl;
  }

  if (file.size > ANNOTATION_RASTER_MAX_BYTES) {
    throw new Error("The image file is too large.");
  }

  const image = await decodeImageBlob(file);
  const pixelCount = (image.naturalWidth || 0) * (image.naturalHeight || 0);
  if (pixelCount > ANNOTATION_RASTER_MAX_PIXELS) {
    throw new Error("The image dimensions are too large.");
  }

  // Preserve compact GIFs directly so animated icons continue animating.
  if (
    kind === "gif" &&
    file.size <= ANNOTATION_GIF_PRESERVE_MAX_BYTES &&
    (await hasGifSignature(file))
  ) {
    const gifBlob =
      file.type.toLowerCase().trim() === "image/gif"
        ? file
        : new Blob([file], { type: "image/gif" });
    const rawDataUrl = await readBlobAsDataUrl(gifBlob);
    if (isSafeAnnotationImageUrl(rawDataUrl)) return rawDataUrl;
  }

  const { width, height } = annotationImageTargetSize(
    image.naturalWidth,
    image.naturalHeight,
    maxSide,
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("A canvas is not available.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, width, height);
  return kind === "jpeg" ? canvas.toDataURL("image/jpeg", 0.9) : canvas.toDataURL("image/png");
}
