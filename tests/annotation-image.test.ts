import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import {
  ANNOTATION_RASTER_MAX_BYTES,
  ANNOTATION_SVG_MAX_BYTES,
  annotationImageKind,
  annotationImageTargetSize,
  clampAnnotationIconSize,
  isSafeAnnotationImageUrl,
  isSvgDataUrl,
  normalizeAnnotationImageUrl,
  readAnnotationImageFile,
  sanitizeSvgToDataUrl,
  titleFromImageFileName,
} from "../packages/plugins/src/plugins/annotation-image";

describe("annotation-image helpers (#4155)", () => {
  let restoreGlobals: (() => void) | null = null;

  beforeEach(() => {
    const { window } = parseHTML("<html><body></body></html>");
    const prevDOMParser = globalThis.DOMParser;
    const prevXMLSerializer = globalThis.XMLSerializer;
    Object.assign(globalThis, {
      DOMParser: window.DOMParser,
      XMLSerializer: (window as unknown as { XMLSerializer?: typeof XMLSerializer }).XMLSerializer,
    });
    restoreGlobals = () => {
      Object.assign(globalThis, {
        DOMParser: prevDOMParser,
        XMLSerializer: prevXMLSerializer,
      });
    };
  });

  afterEach(() => {
    restoreGlobals?.();
    restoreGlobals = null;
  });

  it("classifies supported image types by MIME type and filename extension", () => {
    assert.equal(annotationImageKind("icon.svg", "image/svg+xml"), "svg");
    assert.equal(annotationImageKind("icon.svg", ""), "svg");
    assert.equal(annotationImageKind("badge.PNG", ""), "png");
    assert.equal(annotationImageKind("photo.jpg", "image/jpeg"), "jpeg");
    assert.equal(annotationImageKind("photo.jpeg", ""), "jpeg");
    assert.equal(annotationImageKind("beacon.gif", "image/gif"), "gif");
    assert.equal(annotationImageKind("doc.pdf", "application/pdf"), null);
    assert.equal(annotationImageKind("notes.txt", "text/plain"), null);
  });

  it("computes aspect-preserving downscaled sizes without upscaling", () => {
    assert.deepEqual(annotationImageTargetSize(400, 200, 200), { width: 200, height: 100 });
    assert.deepEqual(annotationImageTargetSize(100, 500, 250), { width: 50, height: 250 });
    assert.deepEqual(annotationImageTargetSize(64, 48, 256), { width: 64, height: 48 });
    assert.deepEqual(annotationImageTargetSize(1000, 1, 100), { width: 100, height: 1 });
  });

  it("clamps icon sizes safely", () => {
    assert.equal(clampAnnotationIconSize(44, 36, 16, 128), 44);
    assert.equal(clampAnnotationIconSize(4, 36, 16, 128), 16);
    assert.equal(clampAnnotationIconSize(500, 36, 16, 128), 128);
    assert.equal(clampAnnotationIconSize(undefined, 36, 16, 128), 36);
    assert.equal(clampAnnotationIconSize("not-a-number", 36, 16, 128), 36);
    assert.equal(clampAnnotationIconSize(-10, 36, 16, 128), 36);
  });

  it("extracts display titles from image file names", () => {
    assert.equal(titleFromImageFileName("site-tower.svg"), "site-tower");
    assert.equal(titleFromImageFileName("/tmp/icons/pump.station.png"), "pump.station");
    assert.equal(titleFromImageFileName("C:\\images\\logo.JPG"), "logo");
  });

  it("validates safe annotation image URLs and rejects unsafe schemes", () => {
    assert.equal(isSafeAnnotationImageUrl("https://example.com/icon.png"), true);
    assert.equal(isSafeAnnotationImageUrl("http://example.com/icon.svg"), true);
    assert.equal(isSafeAnnotationImageUrl("data:image/png;base64,iVBORw0KGgo="), true);
    assert.equal(isSafeAnnotationImageUrl("data:image/gif;base64,R0lGODlh"), true);
    assert.equal(
      isSafeAnnotationImageUrl("data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E"),
      true,
    );
    assert.equal(isSvgDataUrl("data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E"), true);
    assert.equal(isSvgDataUrl("data:image/png;base64,iVBORw0KGgo="), false);

    assert.equal(isSafeAnnotationImageUrl("javascript:alert(1)"), false);
    assert.equal(isSafeAnnotationImageUrl("data:text/html,<script>alert(1)</script>"), false);
    assert.equal(isSafeAnnotationImageUrl("file:///etc/passwd"), false);
    assert.equal(isSafeAnnotationImageUrl(""), false);
    assert.equal(isSafeAnnotationImageUrl(null), false);
  });

  it("sanitizes valid SVGs by stripping scripts, SMIL, event handlers, and unsafe links while keeping quoted paint refs", () => {
    const dirtySvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)">
        <defs><linearGradient id="paint-a"/><linearGradient id="paint-b"/></defs>
        <style>@import url("https://evil.example/a.css"); .a { fill: url('#paint-a'); stroke: url("#paint-b"); background: url(https://evil.example/x.png); }</style>
        <script>alert('xss')</script>
        <foreignObject width="10" height="10"><div>bad</div></foreignObject>
        <set attributeName="href" to="javascript:alert(9)"/>
        <animate attributeName="href" to="https://evil.example/x"/>
        <a href="javascript:alert(2)"><circle cx="12" cy="12" r="10" onclick="alert(3)" style="fill: url('#paint-a')"/></a>
        <use href="#ok-symbol"/>
      </svg>
    `;
    const result = sanitizeSvgToDataUrl(dirtySvg);
    assert.ok(result);
    assert.ok(result.startsWith("data:image/svg+xml;charset=utf-8,"));
    const decoded = decodeURIComponent(result.slice("data:image/svg+xml;charset=utf-8,".length));
    assert.ok(decoded.includes("<circle"));
    assert.ok(decoded.includes('href="#ok-symbol"'));
    assert.ok(decoded.includes("url('#paint-a')"));
    assert.ok(decoded.includes('url("#paint-b")'));
    assert.equal(/<script/i.test(decoded), false);
    assert.equal(/<foreignObject/i.test(decoded), false);
    assert.equal(/<set\b/i.test(decoded), false);
    assert.equal(/<animate\b/i.test(decoded), false);
    assert.equal(/onload=/i.test(decoded), false);
    assert.equal(/onclick=/i.test(decoded), false);
    assert.equal(/javascript:/i.test(decoded), false);
    assert.equal(/@import/i.test(decoded), false);
    assert.equal(/evil\.example/i.test(decoded), false);
  });

  it("accepts namespace-prefixed SVG roots", () => {
    const prefixed = `<q:svg xmlns:q="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><q:circle cx="8" cy="8" r="6"/></q:svg>`;
    const result = sanitizeSvgToDataUrl(prefixed);
    assert.ok(result);
    assert.ok(result.startsWith("data:image/svg+xml;charset=utf-8,"));
  });

  it("sanitizes arbitrary XML namespace-prefixed href/src/action/formaction attributes", () => {
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">
        <a x:href="javascript:alert(1)"><circle cx="12" cy="12" r="5"/></a>
        <image x:href="https://evil.example/track.png" x:src="https://evil.example/src.png" width="10" height="10"/>
        <image x:href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/>
        <use x:href="#safe-ref"/>
        <g action="https://evil.example/post" formaction="javascript:alert(2)"/>
      </svg>
    `;
    const result = sanitizeSvgToDataUrl(svg);
    assert.ok(result);
    const decoded = decodeURIComponent(result.slice("data:image/svg+xml;charset=utf-8,".length));
    assert.equal(/javascript:/i.test(decoded), false);
    assert.equal(/evil\.example/i.test(decoded), false);
    assert.equal(/\baction=/i.test(decoded), false);
    assert.equal(/\bformaction=/i.test(decoded), false);
    assert.ok(decoded.includes('x:href="#safe-ref"'));
    assert.ok(decoded.includes('x:href="data:image/png;base64,iVBORw0KGgo="'));
  });

  it("sanitizes inline SVG data URLs via normalizeAnnotationImageUrl", () => {
    const dirtyUrl =
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>x()</script><circle cx="4" cy="4" r="3"/></svg>',
      );
    const cleaned = normalizeAnnotationImageUrl(dirtyUrl);
    assert.ok(cleaned);
    const decoded = decodeURIComponent(cleaned.slice("data:image/svg+xml;charset=utf-8,".length));
    assert.ok(decoded.includes("<circle"));
    assert.equal(/<script/i.test(decoded), false);
    assert.equal(/onload=/i.test(decoded), false);
    assert.equal(normalizeAnnotationImageUrl("javascript:alert(1)"), null);
    assert.equal(
      normalizeAnnotationImageUrl("https://example.com/icon.png"),
      "https://example.com/icon.png",
    );

    // Data-URL decoding: base64 with %3D padding and unencoded literal 100% in SVG.
    const svgWithPercent =
      'data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><rect width="100%" height="100%"/></svg>';
    assert.ok(normalizeAnnotationImageUrl(svgWithPercent));
    const b64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>',
      "utf8",
    )
      .toString("base64")
      .replace(/=/g, "%3D");
    assert.ok(normalizeAnnotationImageUrl(`data:image/svg+xml;base64,${b64}`));

    // Rejects oversized inline SVG data URLs above ANNOTATION_SVG_MAX_BYTES.
    const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(ANNOTATION_SVG_MAX_BYTES + 16)}--></svg>`;
    assert.equal(normalizeAnnotationImageUrl(`data:image/svg+xml;charset=utf-8,${hugeSvg}`), null);
  });

  it("rejects non-SVG markup in sanitizeSvgToDataUrl", () => {
    assert.equal(sanitizeSvgToDataUrl("<html><body>hi</body></html>"), null);
    assert.equal(sanitizeSvgToDataUrl(""), null);
  });

  it("reads valid SVG files and rejects unsupported or oversized files", async () => {
    const svgFile = new File(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
      ],
      "marker.svg",
      { type: "image/svg+xml" },
    );
    const dataUrl = await readAnnotationImageFile(svgFile);
    assert.ok(dataUrl.startsWith("data:image/svg+xml;charset=utf-8,"));
    assert.equal(isSafeAnnotationImageUrl(dataUrl), true);

    const unsupported = new File(["hello"], "doc.txt", { type: "text/plain" });
    await assert.rejects(() => readAnnotationImageFile(unsupported), /Unsupported image type/);

    const hugeSvg = new File(
      [`<svg>${"a".repeat(ANNOTATION_SVG_MAX_BYTES + 10)}</svg>`],
      "big.svg",
      {
        type: "image/svg+xml",
      },
    );
    await assert.rejects(() => readAnnotationImageFile(hugeSvg), /too large/);

    const hugeRaster = new File([new Uint8Array(ANNOTATION_RASTER_MAX_BYTES + 1)], "huge.png", {
      type: "image/png",
    });
    await assert.rejects(() => readAnnotationImageFile(hugeRaster), /too large/);
  });
});
