import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  describeWmsTileFailure,
  extractWmsServiceException,
  isPermanentWmsException,
  looksLikeImageBytes,
  type GeoLibreLayer,
} from "@geolibre/core";
import { fetchNativeWmsBytes } from "../apps/geolibre-desktop/src/lib/xyz-url";
import { syncLayer } from "../packages/map/src/layer-sync";
import { summarizeDiagnosticError } from "../packages/map/src/map-diagnostic";
import { hasRegisteredProtocol } from "../packages/map/src/protocol-tiles";
import {
  clearTileRequestHeaders,
  setTileRequestHeaders,
} from "../packages/map/src/tile-request-headers";
import {
  parseWebWmsTileUrl,
  WEB_WMS_TILE_PROTOCOL,
  webWmsProtocolHandler,
  webWmsTiles,
  webWmsTileUrl,
  WmsTileError,
} from "../packages/map/src/wms-tile-protocol";
import { proxyWmsTileUrl } from "../packages/map/src/wms-proxy";
import { readNativeRasterSource } from "../packages/plugins/src/plugins/web-service-sync";

// Minimal valid 1x1 transparent PNG (67 bytes, includes IEND chunk).
const VALID_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// Exact MapServer + Squid poisoned-cache payload returned by wms.gebco.net under image/png.
const GEBCO_POISONED_XML = new TextEncoder().encode(
  'Content-Type: text/xml; charset=UTF-8\r\n\r\n<?xml version=\'1.0\' encoding="UTF-8" standalone="no" ?>\n' +
    '<ServiceExceptionReport version="1.3.0" xmlns="http://www.opengis.net/ogc">\n' +
    "<ServiceException>\n" +
    "msSaveImageGDAL(): General error message. Failed to create output PNG file.\n" +
    "Unable to create png file /tmp/6afad755_1fc6c4_5bf.png.\n" +
    "</ServiceException>\n" +
    "</ServiceExceptionReport>\n",
);

const PERMANENT_LAYER_ERROR_XML = new TextEncoder().encode(
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<ServiceExceptionReport version="1.3.0">\n' +
    '<ServiceException code="LayerNotDefined">msWMSLoadGetMapParams(): Layer not found.</ServiceException>\n' +
    "</ServiceExceptionReport>",
);

const SAMPLE_WMS_TILE =
  "https://wms.gebco.net/mapserv?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&LAYERS=GEBCO_LATEST&BBOX=1565430,5322463,1878516,5635549&WIDTH=256&HEIGHT=256";

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

describe("wms-tile-response validators", () => {
  it("recognizes valid raster signatures and rejects XML, HTML, and truncated PNGs", () => {
    assert.equal(looksLikeImageBytes(VALID_PNG), true);
    assert.equal(looksLikeImageBytes(VALID_PNG.subarray(0, 32)), false);
    assert.equal(looksLikeImageBytes(GEBCO_POISONED_XML), false);
    assert.equal(
      looksLikeImageBytes(new TextEncoder().encode("<html>502 Bad Gateway</html>")),
      false,
    );
    assert.equal(looksLikeImageBytes(new Uint8Array(0)), false);

    // JPEG, GIF, WebP, BMP, TIFF, AVIF signatures
    assert.equal(
      looksLikeImageBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(16).fill(0)])),
      true,
    );
    assert.equal(looksLikeImageBytes(new TextEncoder().encode("GIF89a\x01\x00")), true);
    assert.equal(looksLikeImageBytes(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP")), true);
    assert.equal(looksLikeImageBytes(new Uint8Array([0x42, 0x4d, ...new Array(14).fill(0)])), true);
    assert.equal(looksLikeImageBytes(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00])), true);
    assert.equal(looksLikeImageBytes(new TextEncoder().encode("\x00\x00\x00\x1cftypavif")), true);
    assert.equal(looksLikeImageBytes(new TextEncoder().encode("\x00\x00\x00\x1cftypisom")), false);
    // ICO, CUR, JP2, J2K signatures
    assert.equal(looksLikeImageBytes(new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00])), true);
    assert.equal(looksLikeImageBytes(new Uint8Array([0x00, 0x00, 0x02, 0x00, 0x01, 0x00])), true);
    assert.equal(
      looksLikeImageBytes(
        new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]),
      ),
      true,
    );
    assert.equal(looksLikeImageBytes(new Uint8Array([0xff, 0x4f, 0xff, 0x51])), true);
  });

  it("extracts WMS ServiceException messages even with prepended stray headers", () => {
    const info = extractWmsServiceException(GEBCO_POISONED_XML);
    assert.ok(info);
    assert.equal(info.code, undefined);
    assert.match(info.message, /msSaveImageGDAL\(\)/);
    assert.equal(isPermanentWmsException(GEBCO_POISONED_XML), false);
    assert.match(describeWmsTileFailure(GEBCO_POISONED_XML), /^WMS GetMap error: msSaveImageGDAL/);
  });

  it("identifies permanent OGC WMS client error codes", () => {
    const info = extractWmsServiceException(PERMANENT_LAYER_ERROR_XML);
    assert.ok(info);
    assert.equal(info.code, "LayerNotDefined");
    assert.equal(isPermanentWmsException(PERMANENT_LAYER_ERROR_XML), true);
    assert.match(
      describeWmsTileFailure(PERMANENT_LAYER_ERROR_XML),
      /^WMS GetMap error: LayerNotDefined: msWMSLoadGetMapParams/,
    );
  });

  it("extracts OWS ExceptionReport exceptionCode and ExceptionText", () => {
    const ows = new TextEncoder().encode(
      '<ows:ExceptionReport><ows:Exception exceptionCode = "InvalidCRS"><ows:ExceptionText><![CDATA[CRS not supported]]></ows:ExceptionText></ows:Exception></ows:ExceptionReport>',
    );
    assert.equal(isPermanentWmsException(ows), true);
    assert.equal(describeWmsTileFailure(ows), "WMS GetMap error: InvalidCRS: CRS not supported");

    const spacedWms = new TextEncoder().encode(
      '<ServiceExceptionReport><ServiceException code = "LayerNotDefined">Layer not found</ServiceException></ServiceExceptionReport>',
    );
    assert.equal(isPermanentWmsException(spacedWms), true);
    assert.equal(
      describeWmsTileFailure(spacedWms),
      "WMS GetMap error: LayerNotDefined: Layer not found",
    );
  });

  it("falls back cleanly for HTML error pages and binary garbage", () => {
    const html = new TextEncoder().encode("<html><body>Service temporarily busy</body></html>");
    assert.match(describeWmsTileFailure(html), /^WMS GetMap returned no image: <html>/);

    const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    assert.equal(describeWmsTileFailure(garbage), "WMS GetMap returned an unreadable image");
  });
});

describe("webWmsTileUrl and parseWebWmsTileUrl", () => {
  it("wraps HTTP(S) and dev-proxy templates while keeping MapLibre placeholders literal", () => {
    const template =
      "https://wms.gebco.net/mapserv?SERVICE=WMS&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256";
    const wrapped = webWmsTileUrl(template);
    assert.match(wrapped, new RegExp(`^${WEB_WMS_TILE_PROTOCOL}://tile\\?url=`));
    assert.ok(wrapped.includes("{bbox-epsg-3857}"));
    assert.equal(parseWebWmsTileUrl(wrapped), template);
    assert.equal(webWmsTileUrl(wrapped), wrapped);

    const proxied =
      "/__geolibre_wms_proxy?url=https%3A%2F%2Fwms.gebco.net%2Fmapserv%3FBBOX%3D{bbox-epsg-3857}";
    const wrappedProxy = webWmsTileUrl(proxied);
    assert.ok(wrappedProxy.includes("{bbox-epsg-3857}"));
    assert.equal(parseWebWmsTileUrl(wrappedProxy), proxied);
  });

  it("leaves non-WMS layers and desktop custom protocols untouched", () => {
    const desktopUrl = "geolibre-wms://tile?url=https%3A%2F%2Fexample.com%2Fwms";
    assert.equal(webWmsTileUrl(desktopUrl), desktopUrl);
    assert.deepEqual(webWmsTiles("xyz", [SAMPLE_WMS_TILE]), [SAMPLE_WMS_TILE]);
    assert.deepEqual(webWmsTiles("wms", [desktopUrl]), [desktopUrl]);
  });

  it("rejects non-HTTP and arbitrary relative inner URLs", () => {
    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "//evil.example/wms",
      "/other/path?url=https://example.com",
    ]) {
      const wrapped = `${WEB_WMS_TILE_PROTOCOL}://tile?url=${encodeURIComponent(bad)}`;
      assert.throws(() => parseWebWmsTileUrl(wrapped), /Invalid WMS tile URL/);
    }
  });
});

describe("webWmsProtocolHandler", () => {
  it("returns valid tiles on the first attempt and preserves cache headers", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeBitmap = { width: 256, height: 256, close() {} } as unknown as ImageBitmap;

    const result = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          calls.push({ url: String(input), init });
          return new Response(toArrayBuffer(VALID_PNG), {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "max-age=3600",
              Expires: "Wed, 21 Oct 2026 07:28:00 GMT",
            },
          });
        }) as typeof fetch,
        decodeImage: async () => fakeBitmap,
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, SAMPLE_WMS_TILE);
    assert.equal(calls[0].init?.cache, undefined);
    assert.equal(result.data, fakeBitmap);
    assert.equal(result.cacheControl, "max-age=3600");
    assert.equal(result.expires, "Wed, 21 Oct 2026 07:28:00 GMT");
  });

  it("recovers from a poisoned Squid 200 image/png XML cache hit by retrying with cache: reload", async () => {
    const calls: Array<{ url: string; cache?: RequestCache }> = [];
    const fakeBitmap = { width: 256, height: 256, close() {} } as unknown as ImageBitmap;

    const result = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          calls.push({ url: String(input), cache: init?.cache });
          const body = calls.length === 1 ? GEBCO_POISONED_XML : VALID_PNG;
          return new Response(toArrayBuffer(body), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }) as typeof fetch,
        decodeImage: async (bytes) => {
          if (!looksLikeImageBytes(bytes)) {
            throw new DOMException("The image could not be decoded", "EncodingError");
          }
          return fakeBitmap;
        },
      },
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].cache, undefined);
    assert.equal(calls[1].cache, "reload");
    assert.equal(result.data, fakeBitmap);
  });

  it("retries with cache: reload when createImageBitmap rejects a corrupted image stream", async () => {
    const calls: Array<RequestCache | undefined> = [];
    let decodeAttempts = 0;
    const fakeBitmap = { width: 256, height: 256, close() {} } as unknown as ImageBitmap;

    const result = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
          calls.push(init?.cache);
          return new Response(toArrayBuffer(VALID_PNG), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }) as typeof fetch,
        decodeImage: async () => {
          decodeAttempts += 1;
          if (decodeAttempts === 1) {
            throw new DOMException("The image could not be decoded", "EncodingError");
          }
          return fakeBitmap;
        },
      },
    );

    assert.deepEqual(calls, [undefined, "reload"]);
    assert.equal(result.data, fakeBitmap);
  });

  it("does not retry permanent WMS exceptions and surfaces the server message and URL", async () => {
    let fetchCount = 0;
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () => {
          fetchCount += 1;
          return new Response(toArrayBuffer(PERMANENT_LAYER_ERROR_XML), {
            status: 200,
            headers: { "Content-Type": "text/xml" },
          });
        }) as typeof fetch,
        decodeImage: null,
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.match(err.message, /LayerNotDefined/);
        assert.equal(err.url, SAMPLE_WMS_TILE);
        assert.equal(err.status, undefined);
        return true;
      },
    );
    assert.equal(fetchCount, 1);
  });

  it("throws a descriptive WmsTileError when both attempts return a ServiceExceptionReport", async () => {
    let fetchCount = 0;
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () => {
          fetchCount += 1;
          return new Response(toArrayBuffer(GEBCO_POISONED_XML), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }) as typeof fetch,
        decodeImage: null,
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.match(err.message, /msSaveImageGDAL/);
        assert.equal(err.url, SAMPLE_WMS_TILE);
        return true;
      },
    );
    assert.equal(fetchCount, 2);
  });

  it("preserves HTTP status and URL on non-2xx responses and treats 204 as empty", async () => {
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () =>
          new Response("Not Found", { status: 404, statusText: "Not Found" })) as typeof fetch,
        decodeImage: null,
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.equal(err.status, 404);
        assert.equal(err.url, SAMPLE_WMS_TILE);
        return true;
      },
    );

    const empty = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch,
        decodeImage: null,
      },
    );
    assert.ok(empty.data instanceof ArrayBuffer);
    assert.equal(empty.data.byteLength, 0);
  });

  it("forwards registered tile request headers and closes bitmap on abort", async () => {
    const key = "test-wms-auth-headers";
    setTileRequestHeaders(key, ["https://wms.gebco.net/"], { Authorization: "Bearer secret" });
    try {
      let seenHeaders: HeadersInit | undefined;
      let closed = false;
      const controller = new AbortController();

      await assert.rejects(
        webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, controller, {
          fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
            seenHeaders = init?.headers;
            return new Response(toArrayBuffer(VALID_PNG), {
              status: 200,
              headers: { "Content-Type": "image/png" },
            });
          }) as typeof fetch,
          decodeImage: async () => {
            controller.abort();
            return {
              width: 256,
              height: 256,
              close() {
                closed = true;
              },
            } as unknown as ImageBitmap;
          },
        }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      assert.deepEqual(seenHeaders, { Authorization: "Bearer secret" });
      assert.equal(closed, true);
    } finally {
      clearTileRequestHeaders(key);
    }
  });
});

describe("fetchNativeWmsBytes (desktop Tauri retry)", () => {
  it("retries with noCache when the first response is a poisoned ServiceExceptionReport", async () => {
    const calls: Array<{ url: string; noCache?: boolean }> = [];
    const result = await fetchNativeWmsBytes(
      SAMPLE_WMS_TILE,
      new AbortController().signal,
      async (url, _signal, options) => {
        calls.push({ url, noCache: options?.noCache });
        return { data: toArrayBuffer(calls.length === 1 ? GEBCO_POISONED_XML : VALID_PNG) };
      },
    );

    assert.deepEqual(calls, [
      { url: SAMPLE_WMS_TILE, noCache: undefined },
      { url: SAMPLE_WMS_TILE, noCache: true },
    ]);
    assert.equal(looksLikeImageBytes(result.data), true);
  });

  it("fails immediately on a permanent WMS exception without retrying", async () => {
    let calls = 0;
    await assert.rejects(
      fetchNativeWmsBytes(SAMPLE_WMS_TILE, new AbortController().signal, async () => {
        calls += 1;
        return { data: toArrayBuffer(PERMANENT_LAYER_ERROR_XML) };
      }),
      /WMS GetMap error: LayerNotDefined/,
    );
    assert.equal(calls, 1);
  });

  it("preserves the first WMS exception when the noCache retry fails, while propagating aborts", async () => {
    let calls = 0;
    await assert.rejects(
      fetchNativeWmsBytes(SAMPLE_WMS_TILE, new AbortController().signal, async () => {
        calls += 1;
        if (calls === 1) return { data: toArrayBuffer(GEBCO_POISONED_XML) };
        throw new Error("Request failed with status 503 Service Unavailable");
      }),
      /WMS GetMap error: msSaveImageGDAL.*retry failed: Request failed with status 503/,
    );
    assert.equal(calls, 2);

    const abortController = new AbortController();
    let abortCalls = 0;
    await assert.rejects(
      fetchNativeWmsBytes(SAMPLE_WMS_TILE, abortController.signal, async () => {
        abortCalls += 1;
        if (abortCalls === 1) return { data: toArrayBuffer(GEBCO_POISONED_XML) };
        abortController.abort();
        throw new DOMException("Aborted", "AbortError");
      }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
  });

  it("accepts ICO tiles on desktop without rejecting or retrying", async () => {
    const icoBytes = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
    let calls = 0;
    const result = await fetchNativeWmsBytes(
      SAMPLE_WMS_TILE,
      new AbortController().signal,
      async () => {
        calls += 1;
        return { data: toArrayBuffer(icoBytes) };
      },
    );
    assert.equal(calls, 1);
    assert.equal(result.data.byteLength, icoBytes.byteLength);
  });
});

describe("webWmsProtocolHandler decoder authority and error preservation", () => {
  it("accepts browser-decodable formats not in the signature allowlist when decodeImage succeeds", async () => {
    const customBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
    const fakeBitmap = { width: 16, height: 16, close() {} } as unknown as ImageBitmap;
    let calls = 0;

    const result = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async () => {
          calls += 1;
          return new Response(toArrayBuffer(customBytes), {
            status: 200,
            headers: { "Content-Type": "image/x-custom" },
          });
        }) as typeof fetch,
        decodeImage: async () => fakeBitmap,
      },
    );

    assert.equal(calls, 1);
    assert.equal(result.data, fakeBitmap);
  });

  it("does not misclassify a valid PNG whose metadata contains ServiceException text", async () => {
    const meta = new TextEncoder().encode("<ServiceException>metadata</ServiceException>");
    const pngWithMeta = new Uint8Array(VALID_PNG.length + meta.length);
    pngWithMeta.set(VALID_PNG.subarray(0, 33), 0);
    pngWithMeta.set(meta, 33);
    pngWithMeta.set(VALID_PNG.subarray(33), 33 + meta.length);
    const fakeBitmap = { width: 1, height: 1, close() {} } as unknown as ImageBitmap;
    let calls = 0;

    const result = await webWmsProtocolHandler(
      { url: webWmsTileUrl(SAMPLE_WMS_TILE) },
      new AbortController(),
      {
        fetchImpl: (async () => {
          calls += 1;
          return new Response(toArrayBuffer(pngWithMeta), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }) as typeof fetch,
        decodeImage: async () => fakeBitmap,
      },
    );

    assert.equal(calls, 1);
    assert.equal(result.data, fakeBitmap);
  });

  it("retains the browser decode error detail when both attempts fail to decode", async () => {
    const corrupt = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () =>
          new Response(toArrayBuffer(corrupt), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          })) as typeof fetch,
        decodeImage: async () => {
          throw new DOMException("The image could not be decoded", "EncodingError");
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.match(err.message, /EncodingError: The image could not be decoded/);
        return true;
      },
    );
  });

  it("preserves the first WMS exception when the web reload retry fails with HTTP 503 or corrupt bytes", async () => {
    let calls = 0;
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(toArrayBuffer(GEBCO_POISONED_XML), {
              status: 200,
              headers: { "Content-Type": "image/png" },
            });
          }
          return new Response("Unavailable", { status: 503, statusText: "Service Unavailable" });
        }) as typeof fetch,
        decodeImage: async () => {
          throw new DOMException("The image could not be decoded", "EncodingError");
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.equal(err.status, 503);
        assert.match(err.message, /WMS GetMap error: msSaveImageGDAL.*retry failed:.*503/);
        return true;
      },
    );
    assert.equal(calls, 2);

    const corrupt = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    let corruptCalls = 0;
    await assert.rejects(
      webWmsProtocolHandler({ url: webWmsTileUrl(SAMPLE_WMS_TILE) }, new AbortController(), {
        fetchImpl: (async () => {
          corruptCalls += 1;
          const body = corruptCalls === 1 ? GEBCO_POISONED_XML : corrupt;
          return new Response(toArrayBuffer(body), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }) as typeof fetch,
        decodeImage: async () => {
          throw new DOMException("The image could not be decoded", "EncodingError");
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof WmsTileError);
        assert.match(
          err.message,
          /WMS GetMap error: msSaveImageGDAL.*retry failed:.*EncodingError: The image could not be decoded/,
        );
        return true;
      },
    );
    assert.equal(corruptCalls, 2);
  });
});

describe("readNativeRasterSource unwraps geolibre-web-wms:// templates", () => {
  it("strips both the web WMS protocol and inner dev-proxy wrapper before storing tiles", () => {
    const template =
      "https://hazards.fema.gov/arcgis/services/public/NFHLWMS/MapServer/WMSServer?BBOX={bbox-epsg-3857}";
    const wrappedDirect = webWmsTileUrl(template);
    const wrappedProxied = webWmsTileUrl(proxyWmsTileUrl(template));

    const mapStub = {
      getStyle: () => ({
        sources: {
          "fema-source": {
            type: "raster",
            tiles: [wrappedDirect, wrappedProxied],
            tileSize: 256,
          },
        },
      }),
    };
    const captured = readNativeRasterSource(mapStub as never, "fema-source");
    assert.ok(captured);
    assert.deepEqual(captured.tiles, [template, template]);
  });
});

describe("summarizeDiagnosticError", () => {
  it("serializes DOMException and Error fields instead of empty objects", () => {
    const domErr = new DOMException("The image could not be decoded", "EncodingError");
    assert.deepEqual(summarizeDiagnosticError(domErr), {
      name: "EncodingError",
      message: "The image could not be decoded",
    });

    const wmsErr = new WmsTileError("WMS GetMap error: msSaveImageGDAL", {
      status: 500,
      url: SAMPLE_WMS_TILE,
    });
    assert.deepEqual(summarizeDiagnosticError(wmsErr), {
      name: "WmsTileError",
      message: "WMS GetMap error: msSaveImageGDAL",
      status: 500,
      url: SAMPLE_WMS_TILE,
    });
  });
});

describe("syncLayer web WMS routing", () => {
  it("routes HTTP WMS layers through geolibre-web-wms:// and registers the protocol", () => {
    const addedSources: Array<{ id: string; spec: Record<string, unknown> }> = [];
    const mapStub = {
      getSource: () => undefined,
      addSource: (id: string, spec: Record<string, unknown>) => {
        addedSources.push({ id, spec });
      },
      getLayer: () => undefined,
      addLayer: () => {},
      setLayoutProperty: () => {},
      setPaintProperty: () => {},
      getStyle: () => ({ layers: [] }),
    };

    const wmsLayer: GeoLibreLayer = {
      id: "gebco-wms",
      name: "GEBCO Ocean Bathymetry",
      type: "wms",
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      source: {
        type: "raster",
        tiles: [
          "https://wms.gebco.net/mapserv?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&LAYERS=GEBCO_LATEST&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256",
        ],
        tileSize: 256,
      },
      metadata: { service: "wms" },
    };

    syncLayer(mapStub as never, wmsLayer);

    assert.equal(addedSources.length, 1);
    const tiles = addedSources[0].spec.tiles as string[];
    assert.equal(tiles.length, 1);
    assert.match(tiles[0], new RegExp(`^${WEB_WMS_TILE_PROTOCOL}://tile\\?url=`));
    assert.ok(tiles[0].includes("{bbox-epsg-3857}"));
    assert.equal(hasRegisteredProtocol(WEB_WMS_TILE_PROTOCOL), true);
  });
});
