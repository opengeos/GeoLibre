import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Feature, FeatureCollection } from "geojson";
import { normalizeAppParameters } from "@geolibre/core";
import type { GeoLibreLayer } from "@geolibre/core";
import { SKETCHES_SOURCE_KIND } from "@geolibre/plugins/geo-editor-geometry";
import type { AddLayerSpec } from "@geolibre/embed";
import {
  readDrawnFeatures,
  readLayerFeatures,
} from "../apps/geolibre-desktop/src/lib/plugin-layer-queries";
import {
  assertEmbedCapability,
  EMBED_API_SOURCE,
  EMBED_API_VERSION,
  EMBED_FEATURES_DEBOUNCE_MS,
  EMBED_ORIGINS_ENV,
  buildEmbedEvent,
  buildEmbedLayer,
  createFeaturesChangeTracker,
  embedEventTargets,
  embedEventVersions,
  embedLayerSummaries,
  embedRequestVersion,
  isEmbedOriginAllowed,
  parseEmbedOrigins,
  parseEmbedRequest,
  readEmbedOrigins,
  requireAppParameterValue,
  requireEmbedLayer,
  resolveHighlightIds,
  type EmbedHighlightTarget,
} from "../apps/geolibre-desktop/src/lib/embed-api";

/** A tile template that satisfies the addLayer renderable-source check. */
const XYZ_TILE_URL = "https://tiles.example.com/{z}/{x}/{y}.png";

/** Build an inbound host message with the right envelope by default. */
function message(type: string, payload?: unknown, extra: Record<string, unknown> = {}) {
  return { v: EMBED_API_VERSION, type, payload, ...extra };
}

/** A minimal store layer, enough for the layer-facing command helpers. */
function layer(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "roads",
    name: "Roads",
    type: "xyz",
    source: { tiles: [XYZ_TILE_URL] },
    visible: true,
    opacity: 1,
    style: {} as GeoLibreLayer["style"],
    metadata: {},
    ...patch,
  } as GeoLibreLayer;
}

/** A valid `addLayer` spec, as `parseEmbedRequest` would have accepted it. */
function addLayerSpec(patch: Partial<AddLayerSpec> = {}): AddLayerSpec {
  return {
    id: "runtime",
    name: "Runtime",
    type: "xyz",
    source: { tiles: [XYZ_TILE_URL] },
    ...patch,
  };
}

function highlightTarget(patch: Partial<EmbedHighlightTarget> = {}): EmbedHighlightTarget {
  return { layerId: "layer-1", featureIds: [], filter: null, fit: false, ...patch };
}

describe("parseEmbedOrigins", () => {
  it("accepts a comma-separated list and normalizes each entry to an origin", () => {
    assert.deepEqual(
      parseEmbedOrigins("https://erp.example.com, https://portal.example.com/app/"),
      ["https://erp.example.com", "https://portal.example.com"],
    );
  });

  it("keeps an explicit port and deduplicates", () => {
    assert.deepEqual(parseEmbedOrigins("http://localhost:3000 http://localhost:3000/x"), [
      "http://localhost:3000",
    ]);
  });

  it("drops entries that are not parseable origins", () => {
    assert.deepEqual(parseEmbedOrigins("not-a-url, https://ok.example.com, mailto:a@b.com"), [
      "https://ok.example.com",
    ]);
  });

  it("preserves the any-origin wildcard", () => {
    assert.deepEqual(parseEmbedOrigins("*"), ["*"]);
  });

  it("returns an empty list for an unset value", () => {
    assert.deepEqual(parseEmbedOrigins(undefined), []);
    assert.deepEqual(parseEmbedOrigins(""), []);
  });
});

describe("readEmbedOrigins", () => {
  it("prefers the Docker runtime config over the build-time env", () => {
    const origins = readEmbedOrigins(
      { [EMBED_ORIGINS_ENV]: "https://built.example.com" },
      { [EMBED_ORIGINS_ENV]: "https://runtime.example.com" },
    );
    assert.deepEqual(origins, ["https://runtime.example.com"]);
  });

  it("falls back to the build-time env when the runtime config is empty", () => {
    const origins = readEmbedOrigins({ [EMBED_ORIGINS_ENV]: "https://built.example.com" }, {});
    assert.deepEqual(origins, ["https://built.example.com"]);
  });

  it("is empty when neither is configured, which keeps the API off", () => {
    assert.deepEqual(readEmbedOrigins({}, {}), []);
  });

  it("lets deployment.json override the env, and an empty list turns the API off", () => {
    const build = { [EMBED_ORIGINS_ENV]: "https://b.example" };
    const runtime = { [EMBED_ORIGINS_ENV]: "https://a.example" };
    assert.deepEqual(readEmbedOrigins(build, runtime, []), []);
    assert.deepEqual(readEmbedOrigins(build, runtime, ["https://p.example"]), [
      "https://p.example",
    ]);
    assert.deepEqual(readEmbedOrigins(build, runtime, undefined), ["https://a.example"]);
  });
});

describe("isEmbedOriginAllowed", () => {
  const allowed = ["https://erp.example.com"];

  it("allows a listed origin", () => {
    assert.equal(isEmbedOriginAllowed("https://erp.example.com", allowed), true);
  });

  it("rejects any other origin, including a subdomain of a listed one", () => {
    assert.equal(isEmbedOriginAllowed("https://evil.example.com", allowed), false);
    assert.equal(isEmbedOriginAllowed("https://sub.erp.example.com", allowed), false);
    assert.equal(isEmbedOriginAllowed("http://erp.example.com", allowed), false);
  });

  it("rejects everything when nothing is configured", () => {
    assert.equal(isEmbedOriginAllowed("https://erp.example.com", []), false);
  });

  it("allows any origin under the wildcard", () => {
    assert.equal(isEmbedOriginAllowed("https://anything.example.com", ["*"]), true);
    assert.equal(isEmbedOriginAllowed("null", ["*"]), true);
  });

  it("rejects a missing origin unless the wildcard is configured", () => {
    assert.equal(isEmbedOriginAllowed(null, allowed), false);
    assert.equal(isEmbedOriginAllowed(undefined, allowed), false);
  });
});

describe("parseEmbedRequest envelope", () => {
  it("ignores a message without the protocol version", () => {
    assert.equal(parseEmbedRequest({ type: "setView", payload: { zoom: 4 } }), null);
    assert.equal(parseEmbedRequest({ v: 3, type: "setView", payload: { zoom: 4 } }), null);
  });

  it("ignores unrelated postMessage traffic sharing the window", () => {
    assert.equal(parseEmbedRequest(null), null);
    assert.equal(parseEmbedRequest("webpack-hmr"), null);
    assert.equal(parseEmbedRequest(message("somethingElse")), null);
  });

  it("never treats one of our own events as a command", () => {
    const echoed = { ...buildEmbedEvent("ready", {}), type: "setView", payload: { zoom: 4 } };
    assert.equal(parseEmbedRequest(echoed), null);
  });

  it("echoes a host-supplied requestId", () => {
    const parsed = parseEmbedRequest(message("setView", { zoom: 4 }, { requestId: "abc" }));
    assert.deepEqual(parsed, {
      command: { type: "setView", target: { kind: "camera", zoom: 4 } },
      requestId: "abc",
    });
  });
});

describe("parseEmbedRequest: v2 commands", () => {
  it("keeps accepting a v1 request after the protocol bump", () => {
    assert.deepEqual(parseEmbedRequest({ v: 1, type: "getViewport", requestId: "legacy" }), {
      command: { type: "getViewport" },
      requestId: "legacy",
    });
  });

  it("validates visibility, filter, query, add, and export commands", () => {
    assert.deepEqual(
      parseEmbedRequest(message("setLayerVisibility", { layerId: "roads", visible: false })),
      {
        command: { type: "setLayerVisibility", layerId: "roads", visible: false },
        requestId: null,
      },
    );
    assert.deepEqual(parseEmbedRequest(message("listLayers")), {
      command: { type: "listLayers" },
      requestId: null,
    });
    assert.deepEqual(
      parseEmbedRequest(
        message("setFilter", { layerId: "roads", expression: ["==", ["get", "x"], 1] }),
      ),
      {
        command: {
          type: "setFilter",
          layerId: "roads",
          expression: ["==", ["get", "x"], 1],
        },
        requestId: null,
      },
    );
    assert.deepEqual(parseEmbedRequest(message("getViewport")), {
      command: { type: "getViewport" },
      requestId: null,
    });
    assert.deepEqual(
      parseEmbedRequest(
        message("addLayer", {
          spec: { id: "runtime", name: "Runtime", type: "xyz", source: { tiles: [XYZ_TILE_URL] } },
        }),
      ),
      {
        command: {
          type: "addLayer",
          spec: { id: "runtime", name: "Runtime", type: "xyz", source: { tiles: [XYZ_TILE_URL] } },
        },
        requestId: null,
      },
    );
    assert.deepEqual(
      parseEmbedRequest(
        message("addData", {
          url: "https://example.com/data.parquet",
          styleUrl: "https://example.com/style.json",
          fit: false,
        }),
      ),
      {
        command: {
          type: "addData",
          url: "https://example.com/data.parquet",
          styleUrl: "https://example.com/style.json",
          dataType: null,
          fit: false,
        },
        requestId: null,
      },
    );
    assert.deepEqual(
      parseEmbedRequest(
        message("addData", { url: "https://example.com/download/42", dataType: "isoxml" }),
      ),
      {
        command: {
          type: "addData",
          url: "https://example.com/download/42",
          styleUrl: null,
          dataType: "isoxml",
          fit: true,
        },
        requestId: null,
      },
    );
    assert.equal(
      (
        parseEmbedRequest(message("addData", { url: "https://example.com/d", dataType: null })) as {
          command: { dataType: unknown };
        }
      ).command.dataType,
      null,
    );
    assert.deepEqual(
      parseEmbedRequest(message("addData", { url: "https://example.com/data.geojson" })),
      {
        command: {
          type: "addData",
          url: "https://example.com/data.geojson",
          styleUrl: null,
          dataType: null,
          fit: true,
        },
        requestId: null,
      },
    );
    assert.deepEqual(parseEmbedRequest(message("exportImage")), {
      command: { type: "exportImage" },
      requestId: null,
    });
  });

  it("drops a malformed addData dataType with a warning, like the ?dataType= parameter", () => {
    const seen: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => void seen.push(String(message));
    try {
      for (const dataType of ["Not Valid", 7]) {
        const parsed = parseEmbedRequest(
          message("addData", { url: "https://example.com/d", dataType }),
        ) as { command: { dataType: unknown } };
        assert.equal(parsed.command.dataType, null);
      }
    } finally {
      console.warn = original;
    }
    assert.equal(seen.length, 2);
  });

  it("treats an empty addData dataType as no hint, without a warning", () => {
    const seen: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => void seen.push(String(message));
    try {
      for (const dataType of ["", "   "]) {
        const parsed = parseEmbedRequest(
          message("addData", { url: "https://example.com/d", dataType }),
        ) as { command: { dataType: unknown } };
        assert.equal(parsed.command.dataType, null);
      }
    } finally {
      console.warn = original;
    }
    assert.equal(seen.length, 0);
  });

  it("lower-cases an addData dataType, like the ?dataType= parameter", () => {
    const parsed = parseEmbedRequest(
      message("addData", { url: "https://example.com/d", dataType: " IsoXml " }),
    ) as { command: { dataType: unknown } };
    assert.equal(parsed.command.dataType, "isoxml");
  });

  it("rejects invalid addData URLs and options", () => {
    for (const payload of [
      { url: "file:///tmp/data.geojson" },
      { url: "/relative.geojson" },
      { url: "https://example.com/data.geojson", styleUrl: "data:text/json,{}" },
      { url: "https://example.com/data.geojson", fit: "yes" },
    ]) {
      assert.match(
        (parseEmbedRequest(message("addData", payload)) as { error: string }).error,
        /^addData:/,
      );
    }
  });
});

describe("parseEmbedRequest: setFilter", () => {
  it("accepts a compiling filter expression and a null clear", () => {
    for (const expression of [
      ["==", ["get", "kind"], "road"],
      ["all", [">", ["get", "pop"], 1000], ["!", ["has", "hidden"]]],
      null,
    ]) {
      const parsed = parseEmbedRequest(message("setFilter", { layerId: "roads", expression }));
      assert.deepEqual(parsed, {
        command: { type: "setFilter", layerId: "roads", expression },
        requestId: null,
      });
    }
  });

  it("rejects an expression the style spec cannot compile", () => {
    // Acked `ok` before: the store write always succeeds, and the failure only
    // showed up later inside layer-sync, where the host could never see it.
    const unknownOperator = parseEmbedRequest(
      message("setFilter", { layerId: "roads", expression: ["nonsense", 1] }),
    );
    assert.ok(unknownOperator && "error" in unknownOperator);
    assert.match(unknownOperator.error, /^setFilter: .*Unknown expression "nonsense"/);

    const mistyped = parseEmbedRequest(
      message("setFilter", { layerId: "roads", expression: ["==", "x", 1] }),
    );
    assert.ok(mistyped && "error" in mistyped);
    assert.match(mistyped.error, /Cannot compare types/);
  });

  it("stores the expression the style spec compiled, not the raw one", () => {
    // `undefined`, `NaN`, and `Infinity` survive a structured clone but become
    // `null` in the JSON the compile sees. layer-sync has to get the array that
    // was actually checked, or the `ok` ack covers a value nothing validated.
    const parsed = parseEmbedRequest(
      message("setFilter", { layerId: "roads", expression: ["==", ["get", "x"], undefined] }),
    );
    assert.ok(parsed && !("error" in parsed));
    assert.deepEqual(parsed.command, {
      type: "setFilter",
      layerId: "roads",
      expression: ["==", ["get", "x"], null],
    });
  });

  it("rejects an empty expression rather than storing a filter that does nothing", () => {
    const parsed = parseEmbedRequest(message("setFilter", { layerId: "roads", expression: [] }));
    assert.ok(parsed && "error" in parsed);
    assert.equal(parsed.error, "setFilter: not a MapLibre filter expression");
  });

  it("still requires a layerId and an array or null", () => {
    for (const payload of [
      { layerId: "", expression: null },
      { layerId: "roads", expression: "kind = road" },
    ]) {
      assert.deepEqual(parseEmbedRequest(message("setFilter", payload)), {
        error: "setFilter: expected layerId and a MapLibre expression array or null",
        requestId: null,
      });
    }
  });
});

describe("parseEmbedRequest: addLayer", () => {
  it("rejects a spec whose source carries nothing renderable", () => {
    // An `xyz` layer whose source has no usable tile template would be acked as
    // a success and then render nothing, so it is refused up front instead.
    for (const source of [{ tiles: [] }, { minzoom: 0 }]) {
      assert.deepEqual(parseEmbedRequest(message("addLayer", { spec: addLayerSpec({ source }) })), {
        error: 'addLayer: a "xyz" layer needs a source with a url or tiles',
        requestId: null,
      });
    }
  });

  it("does not let inline features stand in for a URL- or tile-backed source", () => {
    // Only `geojson` and `deckgl-viz` render from inline features; every other
    // renderer reads a URL or tiles and ignores the blob, so accepting these
    // would be the same silent no-op in a different shape.
    const empty = { type: "FeatureCollection", features: [] };
    for (const spec of [
      addLayerSpec({ geojson: empty, source: {} }),
      addLayerSpec({ source: { data: empty } }),
      addLayerSpec({ type: "vector-tiles", source: { data: empty } }),
      addLayerSpec({ type: "pmtiles", geojson: empty, source: {} }),
      addLayerSpec({ type: "image", geojson: empty, source: { coordinates: [] } }),
      addLayerSpec({ type: "video", geojson: empty, source: {} }),
      addLayerSpec({ type: "cog", source: { data: empty } }),
    ]) {
      const parsed = parseEmbedRequest(message("addLayer", { spec }));
      assert.ok(parsed && "error" in parsed, `expected ${spec.type} to be rejected`);
      assert.match(parsed.error, /needs a source with a url or tiles$/);
    }
  });

  it("accepts inline features on the spec or on the source for a data-backed type", () => {
    const empty = { type: "FeatureCollection", features: [] };
    for (const spec of [
      addLayerSpec({ type: "geojson", source: {}, geojson: empty }),
      addLayerSpec({ type: "geojson", source: { type: "geojson", data: empty } }),
      addLayerSpec({ type: "deckgl-viz", source: {}, geojson: empty }),
      addLayerSpec({ type: "cog", source: { url: "https://x/y.tif" } }),
      // A string `data` is a URL, which counts for a tile-backed type too.
      addLayerSpec({ source: { data: "https://x/features.json" } }),
      // A custom map protocol is a legitimate layer source, unlike loadProject.
      addLayerSpec({ type: "pmtiles", source: { url: "pmtiles://https://x/y.pmtiles" } }),
    ]) {
      const parsed = parseEmbedRequest(message("addLayer", { spec }));
      assert.ok(parsed && !("error" in parsed), `expected ${spec.type} to parse`);
    }
  });

  it("refuses a script-capable or local URL scheme on any source field", () => {
    for (const [field, spec] of [
      ["source.url", addLayerSpec({ source: { url: "javascript:alert(1)" } })],
      ["source.tiles", addLayerSpec({ source: { tiles: [" JavaScript:alert(1)"] } })],
      ["source.data", addLayerSpec({ type: "geojson", source: { data: "data:text/html,x" } })],
      ["metadata.originalUrl", addLayerSpec({ metadata: { originalUrl: "file:///etc/passwd" } })],
      ["blob", addLayerSpec({ source: { url: "blob:https://host/abc" } })],
      // A browser strips tab/newline/carriage return from anywhere in a URL,
      // so these name the blocked schemes too.
      ["split scheme", addLayerSpec({ source: { url: "java\tscript:alert(1)" } })],
      ["newline in scheme", addLayerSpec({ type: "geojson", source: { data: "da\nta:x" } })],
      ["carriage return", addLayerSpec({ source: { tiles: ["file\r:///etc/passwd"] } })],
    ] as const) {
      const parsed = parseEmbedRequest(message("addLayer", { spec }));
      assert.ok(parsed && "error" in parsed, `expected ${field} to be rejected`);
      assert.match(parsed.error, /^addLayer: unsupported URL scheme/);
    }
  });

  it("names the normalized scheme in the error, not the split-up raw one", () => {
    const parsed = parseEmbedRequest(
      message("addLayer", { spec: addLayerSpec({ source: { url: "java\tscript:alert(1)" } }) }),
    );
    assert.ok(parsed && "error" in parsed);
    assert.equal(parsed.error, 'addLayer: unsupported URL scheme in "javascript:"');
  });

  it("parses the readiness ping command", () => {
    const parsed = parseEmbedRequest({ ...message("ping", {}), requestId: "req-1" });
    assert.deepEqual(parsed, { command: { type: "ping" }, requestId: "req-1" });
  });
});

describe("requireEmbedLayer", () => {
  it("returns the named layer", () => {
    const roads = layer();
    assert.equal(requireEmbedLayer([layer({ id: "parcels" }), roads], "roads"), roads);
  });

  it("throws the ack message a host sees for an unknown layer", () => {
    // The failure `setLayerVisibility`, `setFilter`, and `highlightFeature` all
    // report when the host names a layer the project no longer has.
    assert.throws(() => requireEmbedLayer([layer()], "missing"), /No layer with id "missing"/);
    assert.throws(() => requireEmbedLayer([], "roads"), /No layer with id "roads"/);
  });
});

describe("requireAppParameterValue", () => {
  const ring = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ];
  const area = { type: "Polygon", coordinates: [ring] };
  const parameters = normalizeAppParameters([
    { id: "distance", type: "number", min: 10, max: 50, value: 20 },
    { id: "class", type: "select", options: ["road", "rail"], value: "road" },
    { id: "labels", type: "boolean", value: false },
    { id: "period", type: "date-range", value: ["2025-01-01", "2025-02-01"] },
    { id: "area", type: "aoi", value: null, defaultValue: area },
  ])!;
  const check = (id: string, value: unknown) => requireAppParameterValue(parameters, id, value);

  it("returns a value its parameter can hold", () => {
    for (const [id, value] of [
      ["distance", 10],
      ["distance", 50],
      ["class", "rail"],
      ["labels", true],
      ["period", ["2025-03-01", "2025-04-01"]],
      ["period", ["2025-03-01T00:00:00Z", "2025-03-01T00:00:00Z"]],
      ["area", { type: "MultiPolygon", coordinates: [[ring]] }],
      ["area", null],
    ] as const) {
      assert.equal(check(id, value), value);
    }
  });

  it("rejects what the store would quietly replace", () => {
    for (const value of [9, 51, "20", Number.NaN, null]) {
      assert.throws(() => check("distance", value), /"distance": expected a number from 10 to 50/);
    }
    assert.throws(() => check("class", "river"), /expected one of "road", "rail"/);
    assert.throws(() => check("labels", "true"), /expected true or false/);
    for (const value of [
      "2025-01-01",
      ["2025-01-01"],
      ["soon", "later"],
      ["March 1 2025", "March 2 2025"],
      ["2025-03-01", "2025-01-01"],
      null,
    ]) {
      assert.throws(() => check("period", value), /expected a \[start, end\] pair/);
    }
    for (const value of [
      { type: "Point", coordinates: [0, 0] },
      { ...area, coordinates: [] },
    ]) {
      assert.throws(() => check("area", value), /expected a Polygon or MultiPolygon/);
    }
  });

  it("names an unknown parameter", () => {
    assert.throws(() => check("size", 1), /No app parameter with id "size"/);
    assert.throws(() => check("constructor", 1), /No app parameter with id "constructor"/);
  });
});

describe("parseEmbedRequest: app parameters", () => {
  const parse = (type: string, payload?: unknown) =>
    parseEmbedRequest(message(type, payload, { requestId: "r" }));

  it("accepts the three commands", () => {
    assert.deepEqual(parse("getAppParameters"), {
      command: { type: "getAppParameters" },
      requestId: "r",
    });
    assert.deepEqual(parse("resetAppParameters"), {
      command: { type: "resetAppParameters" },
      requestId: "r",
    });
    for (const value of [0, false, null]) {
      assert.deepEqual(parse("setAppParameter", { id: "distance", value }), {
        command: { type: "setAppParameter", id: "distance", value },
        requestId: "r",
      });
    }
  });

  it("needs an id and a value", () => {
    assert.deepEqual(parse("setAppParameter", { value: 1 }), {
      error: "setAppParameter: id must be a non-empty string",
      requestId: "r",
    });
    assert.deepEqual(parse("setAppParameter", { id: "distance" }), {
      error: "setAppParameter: value is required",
      requestId: "r",
    });
  });
});

describe("embedLayerSummaries", () => {
  it("projects only the fields listLayers publishes", () => {
    assert.deepEqual(
      embedLayerSummaries([
        layer({ opacity: 0.5, geojson: { type: "FeatureCollection", features: [] } }),
        layer({ id: "parcels", name: "Parcels", type: "geojson", visible: false }),
      ]),
      [
        { id: "roads", name: "Roads", type: "xyz", visible: true, opacity: 0.5 },
        { id: "parcels", name: "Parcels", type: "geojson", visible: false, opacity: 1 },
      ],
    );
  });
});

describe("buildEmbedLayer", () => {
  it("fills the store defaults a spec left out", () => {
    assert.deepEqual(buildEmbedLayer(addLayerSpec(), []), {
      id: "runtime",
      name: "Runtime",
      type: "xyz",
      source: { tiles: [XYZ_TILE_URL] },
      visible: true,
      opacity: 1,
      style: {},
      metadata: {},
    });
  });

  it("keeps the optional blocks a spec did supply", () => {
    const geojson = { type: "FeatureCollection", features: [] };
    assert.deepEqual(
      buildEmbedLayer(
        addLayerSpec({
          visible: false,
          opacity: 0.25,
          style: { color: "#ff0000" },
          metadata: { note: "from the host" },
          geojson,
          beforeId: "basemap",
        }),
        [],
      ),
      {
        id: "runtime",
        name: "Runtime",
        type: "xyz",
        source: { tiles: [XYZ_TILE_URL] },
        visible: false,
        opacity: 0.25,
        style: { color: "#ff0000" },
        metadata: { note: "from the host" },
        geojson,
        beforeId: "basemap",
      },
    );
  });

  it("refuses an id already in the project", () => {
    assert.throws(
      () => buildEmbedLayer(addLayerSpec({ id: "roads" }), [layer()]),
      /A layer with id "roads" already exists/,
    );
  });

  it("refuses a type no renderer knows", () => {
    // A made-up type would be added to the store and listed by `listLayers`,
    // but `layer-sync` has no branch for it, so nothing would ever draw.
    assert.throws(
      () => buildEmbedLayer(addLayerSpec({ type: "wobble" }), []),
      /Unsupported layer type "wobble"/,
    );
  });
});

describe("parseEmbedRequest: loadProject", () => {
  it("accepts an http(s) project URL", () => {
    assert.deepEqual(
      parseEmbedRequest(message("loadProject", { url: "https://x/p.geolibre.json" })),
      {
        command: { type: "loadProject", url: "https://x/p.geolibre.json" },
        requestId: null,
      },
    );
  });

  it("accepts a same-origin absolute path", () => {
    const parsed = parseEmbedRequest(message("loadProject", { url: "/projects/p.geolibre.json" }));
    assert.deepEqual(parsed, {
      command: { type: "loadProject", url: "/projects/p.geolibre.json" },
      requestId: null,
    });
  });

  it("reports an error for a non-fetchable scheme instead of loading it", () => {
    const parsed = parseEmbedRequest(message("loadProject", { url: "javascript:alert(1)" }));
    assert.ok(parsed && "error" in parsed);
  });

  it("reports an error when the url is missing", () => {
    const parsed = parseEmbedRequest(message("loadProject", {}));
    assert.ok(parsed && "error" in parsed);
  });
});

describe("parseEmbedRequest: setView", () => {
  it("parses a bbox", () => {
    const parsed = parseEmbedRequest(message("setView", { bbox: [-1, -2, 3, 4] }));
    assert.deepEqual(parsed, {
      command: { type: "setView", target: { kind: "bbox", bbox: [-1, -2, 3, 4] } },
      requestId: null,
    });
  });

  it("parses a center/zoom camera and keeps only the fields sent", () => {
    const parsed = parseEmbedRequest(message("setView", { center: [10, 20], zoom: 12, pitch: 45 }));
    assert.deepEqual(parsed, {
      command: {
        type: "setView",
        target: { kind: "camera", center: [10, 20], zoom: 12, pitch: 45 },
      },
      requestId: null,
    });
  });

  it("rejects a bbox with a non-finite value rather than flying to NaN", () => {
    const parsed = parseEmbedRequest(message("setView", { bbox: [-1, -2, 3, Number.NaN] }));
    assert.ok(parsed && "error" in parsed);
  });

  it("rejects an empty payload", () => {
    const parsed = parseEmbedRequest(message("setView", {}));
    assert.ok(parsed && "error" in parsed);
  });
});

describe("parseEmbedRequest: highlightFeature", () => {
  it("accepts a single feature id, as a string or a number", () => {
    for (const featureId of ["7", 7]) {
      const parsed = parseEmbedRequest(message("highlightFeature", { layerId: "l", featureId }));
      assert.deepEqual(parsed, {
        command: {
          type: "highlightFeature",
          target: { layerId: "l", featureIds: ["7"], filter: null, fit: false },
        },
        requestId: null,
      });
    }
  });

  it("merges featureId with featureIds without duplicating", () => {
    const parsed = parseEmbedRequest(
      message("highlightFeature", {
        layerId: "l",
        featureId: "a",
        featureIds: ["a", "b"],
        fit: true,
      }),
    );
    assert.deepEqual(parsed, {
      command: {
        type: "highlightFeature",
        target: { layerId: "l", featureIds: ["a", "b"], filter: null, fit: true },
      },
      requestId: null,
    });
  });

  it("accepts a property filter and treats an empty target as a clear", () => {
    const filtered = parseEmbedRequest(
      message("highlightFeature", { layerId: "l", filter: { parcel: "A-1" } }),
    );
    assert.deepEqual(filtered, {
      command: {
        type: "highlightFeature",
        target: { layerId: "l", featureIds: [], filter: { parcel: "A-1" }, fit: false },
      },
      requestId: null,
    });
    const cleared = parseEmbedRequest(message("highlightFeature", { layerId: "l" }));
    assert.ok(cleared && "command" in cleared);
  });

  it("requires a layerId", () => {
    const parsed = parseEmbedRequest(message("highlightFeature", { featureId: "a" }));
    assert.ok(parsed && "error" in parsed);
  });
});

describe("parseEmbedRequest: openTool", () => {
  it("passes the tool id through and stringifies scalar params", () => {
    const parsed = parseEmbedRequest(
      message("openTool", {
        id: "buffer",
        params: { distance: 100, dissolve: true, name: "x", bad: { nested: 1 } },
      }),
    );
    assert.deepEqual(parsed, {
      command: {
        type: "openTool",
        id: "buffer",
        params: { distance: "100", dissolve: "true", name: "x" },
      },
      requestId: null,
    });
  });

  it("defaults to no params", () => {
    const parsed = parseEmbedRequest(message("openTool", { id: "slope" }));
    assert.deepEqual(parsed, {
      command: { type: "openTool", id: "slope", params: {} },
      requestId: null,
    });
  });

  it("requires an id", () => {
    const parsed = parseEmbedRequest(message("openTool", {}));
    assert.ok(parsed && "error" in parsed);
  });
});

describe("resolveHighlightIds", () => {
  // Geometry is irrelevant here (only ids and properties are read), so these
  // fixtures declare it as null and type accordingly.
  const features: Feature<null>[] = [
    { type: "Feature", id: "f1", properties: { parcel: "A-1", area: 12 }, geometry: null },
    { type: "Feature", properties: { parcel: "A-2", area: 34 }, geometry: null },
    { type: "Feature", id: "f3", properties: { parcel: "A-1", area: 56 }, geometry: null },
  ];

  it("keeps an explicit id that the layer actually carries", () => {
    assert.deepEqual(resolveHighlightIds(features, highlightTarget({ featureIds: ["f3"] })), [
      "f3",
    ]);
  });

  it("resolves an explicit id against the index convention for an id-less feature", () => {
    assert.deepEqual(resolveHighlightIds(features, highlightTarget({ featureIds: ["1"] })), ["1"]);
  });

  it("drops an explicit id no feature carries, rather than selecting a phantom", () => {
    assert.deepEqual(resolveHighlightIds(features, highlightTarget({ featureIds: ["NOPE"] })), []);
    assert.deepEqual(
      resolveHighlightIds(features, highlightTarget({ featureIds: ["f1", "NOPE"] })),
      ["f1"],
    );
  });

  it("resolves nothing when the layer has no readable features", () => {
    assert.deepEqual(resolveHighlightIds([], highlightTarget({ featureIds: ["f1"] })), []);
  });

  it("matches every feature satisfying the filter, in feature order", () => {
    const ids = resolveHighlightIds(features, highlightTarget({ filter: { parcel: "A-1" } }));
    assert.deepEqual(ids, ["f1", "f3"]);
  });

  it("falls back to the feature index for a feature without an id", () => {
    const ids = resolveHighlightIds(features, highlightTarget({ filter: { parcel: "A-2" } }));
    assert.deepEqual(ids, ["1"]);
  });

  it("matches a numeric property sent as a string by the host", () => {
    const ids = resolveHighlightIds(features, highlightTarget({ filter: { area: "34" } }));
    assert.deepEqual(ids, ["1"]);
  });

  it("requires every filter pair to match", () => {
    const ids = resolveHighlightIds(
      features,
      highlightTarget({ filter: { parcel: "A-1", area: 56 } }),
    );
    assert.deepEqual(ids, ["f3"]);
  });

  it("does not duplicate a feature already named explicitly", () => {
    const ids = resolveHighlightIds(
      features,
      highlightTarget({ featureIds: ["f1"], filter: { parcel: "A-1" } }),
    );
    assert.deepEqual(ids, ["f1", "f3"]);
  });
});

describe("embedEventTargets", () => {
  const allowed = ["https://erp.example.com", "https://portal.example.com"];

  it("broadcasts to every configured origin until the host has spoken", () => {
    // Otherwise a host would have to send a request just to hear `ready`.
    assert.deepEqual(embedEventTargets(null, allowed), allowed);
  });

  it("scopes to the host's exact origin once it is known", () => {
    // Keeps later payloads off any other frame that shares the allowlist.
    assert.deepEqual(embedEventTargets("https://erp.example.com", allowed), [
      "https://erp.example.com",
    ]);
  });

  it("collapses a wildcard allowlist to the wildcard target", () => {
    assert.deepEqual(embedEventTargets(null, ["*", "https://erp.example.com"]), ["*"]);
  });

  it("still prefers a learned origin over the wildcard", () => {
    assert.deepEqual(embedEventTargets("https://erp.example.com", ["*"]), [
      "https://erp.example.com",
    ]);
  });
});

describe("embedEventVersions", () => {
  it("sends both versions before a host has sent a request", () => {
    // A listen-only v1 host never sends one, so it would otherwise be pinned to
    // nothing and hear only v2 — which a strict `message.v !== 1` filter drops.
    assert.deepEqual(embedEventVersions(undefined, null), [2, 1]);
  });

  it("pins broadcasts to the version the host's first request used", () => {
    assert.deepEqual(embedEventVersions(undefined, 1), [1]);
    assert.deepEqual(embedEventVersions(undefined, 2), [2]);
  });

  it("answers a request in its own version, whatever the host was pinned to", () => {
    assert.deepEqual(embedEventVersions(1, 2), [1]);
    assert.deepEqual(embedEventVersions(2, 1), [2]);
    assert.deepEqual(embedEventVersions(1, null), [1]);
  });
});

describe("embedRequestVersion", () => {
  it("reads a v1 envelope as v1 and anything else as the current version", () => {
    assert.equal(embedRequestVersion({ v: 1, type: "getViewport" }), 1);
    assert.equal(embedRequestVersion({ v: EMBED_API_VERSION, type: "getViewport" }), 2);
    // parseEmbedRequest has already rejected an unsupported version, so the
    // remaining values are only reachable when it accepted the message.
    assert.equal(embedRequestVersion({ type: "getViewport" }), 2);
    assert.equal(embedRequestVersion({ v: "1" }), 2);
    assert.equal(embedRequestVersion(null), 2);
  });
});

describe("buildEmbedEvent", () => {
  it("stamps the version and source so a host can filter its own traffic", () => {
    assert.deepEqual(buildEmbedEvent("ready", { version: "2.2.0" }), {
      v: EMBED_API_VERSION,
      source: EMBED_API_SOURCE,
      type: "ready",
      payload: { version: "2.2.0" },
    });
  });
});

it("validates renderer selection commands", () => {
  assert.deepEqual(
    parseEmbedRequest({ v: 2, type: "setRenderer", payload: { renderer: "cesium" } }),
    {
      command: { type: "setRenderer", renderer: "cesium" },
      requestId: null,
    },
  );
  assert.ok(
    "error" in parseEmbedRequest({ v: 2, type: "setRenderer", payload: { renderer: "unknown" } })!,
  );
  assert.deepEqual(parseEmbedRequest({ v: 2, type: "getRenderer" }), {
    command: { type: "getRenderer" },
    requestId: null,
  });
});

/** A point feature, with the id exactly as a host would have stored it. */
function point(id: string | number | undefined, name = "p"): Feature {
  return {
    type: "Feature",
    ...(id === undefined ? {} : { id }),
    geometry: { type: "Point", coordinates: [8, 52] },
    properties: { name },
  };
}

function collection(...features: Feature[]): FeatureCollection {
  return { type: "FeatureCollection", features };
}

function sketchesLayer(geojson: FeatureCollection): GeoLibreLayer {
  return layer({
    id: "sketches-1",
    name: "Sketches",
    type: "geojson",
    source: { type: "geojson" },
    metadata: { sourceKind: SKETCHES_SOURCE_KIND },
    geojson,
  });
}

describe("parseEmbedRequest: getLayerFeatures and getDrawnFeatures", () => {
  it("accepts a layerId", () => {
    assert.deepEqual(parseEmbedRequest(message("getLayerFeatures", { layerId: "parcels" })), {
      command: { type: "getLayerFeatures", layerId: "parcels" },
      requestId: null,
    });
  });

  it("rejects a layerId that is missing, empty, null, or not a string", () => {
    for (const payload of [undefined, null, [], {}, { layerId: undefined }]) {
      const result = parseEmbedRequest(message("getLayerFeatures", payload, { requestId: "r" }));
      assert.ok(result && "error" in result, `accepted ${JSON.stringify(payload)}`);
    }
    for (const layerId of ["", null, 7, true, ["a"], { id: "a" }]) {
      const result = parseEmbedRequest(
        message("getLayerFeatures", { layerId }, { requestId: "r" }),
      );
      assert.ok(result && "error" in result, `accepted ${JSON.stringify(layerId)}`);
      assert.match((result as { error: string }).error, /getLayerFeatures: layerId/);
      assert.equal((result as { requestId: string | null }).requestId, "r");
    }
  });

  it("accepts getDrawnFeatures with any payload", () => {
    for (const payload of [undefined, {}, null, []]) {
      assert.deepEqual(
        parseEmbedRequest(message("getDrawnFeatures", payload, { requestId: "r" })),
        {
          command: { type: "getDrawnFeatures" },
          requestId: "r",
        },
      );
    }
  });

  it("is accepted from a v1 host too", () => {
    for (const type of ["getLayerFeatures", "getDrawnFeatures"]) {
      const result = parseEmbedRequest({ v: 1, type, payload: { layerId: "a" } });
      assert.ok(result && "command" in result);
    }
  });
});

describe("readLayerFeatures and readDrawnFeatures", () => {
  const parcels = layer({
    id: "parcels",
    type: "geojson",
    source: { type: "geojson" },
    geojson: collection(point("a"), point(7), point(0), point(undefined)),
  });

  it("returns the named layer's features as an array", () => {
    const result = readLayerFeatures([parcels], "parcels");
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 4);
  });

  it("returns string and numeric ids exactly as stored, without renumbering", () => {
    const features = readLayerFeatures([parcels], "parcels");
    assert.equal(features[0]?.id, "a");
    assert.equal(features[1]?.id, 7);
    assert.equal(features[2]?.id, 0);
    assert.ok(!("id" in features[3]!), "an id-less feature must stay id-less");
  });

  it("rejects an unknown layer", () => {
    assert.throws(() => readLayerFeatures([parcels], "nope"), /No layer with id "nope"/);
  });

  it("returns an empty array for a layer without in-memory features, like the plugin API", () => {
    const raster = layer({ id: "dem", type: "cog" as GeoLibreLayer["type"] });
    assert.deepEqual(readLayerFeatures([raster], "dem"), []);
    const remote = layer({
      id: "remote",
      type: "geojson",
      source: { type: "geojson", url: "https://example.com/big.geojson" },
    });
    assert.deepEqual(readLayerFeatures([remote], "remote"), []);
  });

  it("returns a copy: mutating it leaves the store object untouched", () => {
    const stored = collection(point("a", "original"));
    const result = readLayerFeatures([layer({ id: "x", type: "geojson", geojson: stored })], "x");
    assert.notEqual(result[0], stored.features[0]);
    (result[0]!.properties as Record<string, unknown>).name = "changed";
    (result[0]!.geometry as { coordinates: number[] }).coordinates[0] = 0;
    result.push(point("b"));
    assert.equal(stored.features.length, 1);
    assert.equal((stored.features[0]!.properties as Record<string, unknown>).name, "original");
    assert.equal((stored.features[0]!.geometry as { coordinates: number[] }).coordinates[0], 8);
  });

  it("returns plain JSON-serializable data", () => {
    const result = readLayerFeatures([parcels], "parcels");
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });

  it("returns the drawn features of the Sketches layer", () => {
    const sketches = sketchesLayer(collection(point("s1")));
    assert.deepEqual(
      readDrawnFeatures([parcels, sketches]).map((feature) => feature.id),
      ["s1"],
    );
  });

  it("combines every Sketches layer", () => {
    const second = { ...sketchesLayer(collection(point("s2"))), id: "sketches-2" };
    assert.deepEqual(
      readDrawnFeatures([sketchesLayer(collection(point("s1"))), parcels, second]).map(
        (feature) => feature.id,
      ),
      ["s1", "s2"],
    );
  });

  it("finds the Sketches layer by its marker, not its name", () => {
    const renamed = { ...sketchesLayer(collection(point("s1"))), name: "My drawings" };
    assert.equal(readDrawnFeatures([renamed]).length, 1);
  });

  it("returns an empty array, not an error, when nothing is drawn yet", () => {
    assert.deepEqual(readDrawnFeatures([parcels]), []);
    assert.deepEqual(readDrawnFeatures([]), []);
    assert.deepEqual(readDrawnFeatures([sketchesLayer(collection())]), []);
  });

  it("returns drawn features as a copy", () => {
    const stored = collection(point("s1", "original"));
    const result = readDrawnFeatures([sketchesLayer(stored)]);
    (result[0]!.properties as Record<string, unknown>).name = "changed";
    assert.equal((stored.features[0]!.properties as Record<string, unknown>).name, "original");
  });
});

describe("assertEmbedCapability", () => {
  it("passes when the capability is granted", () => {
    assert.doesNotThrow(() => assertEmbedCapability(new Set(["export:data"]), "export:data"));
  });

  it("throws the standard message when it is denied", () => {
    assert.throws(
      () => assertEmbedCapability(new Set(["data:add"]), "export:data"),
      /^Error: Missing export:data capability$/,
    );
    assert.throws(() => assertEmbedCapability(new Set(), "export:data"), /Missing export:data/);
  });
});

describe("createFeaturesChangeTracker", () => {
  const geo = (id: string, ...features: Feature[]) =>
    layer({ id, type: "geojson", source: { type: "geojson" }, geojson: collection(...features) });

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  function setup() {
    let layers: GeoLibreLayer[] = [];
    const reports: Array<{ layerId: string; featureCount: number; removed?: boolean }> = [];
    const tracker = createFeaturesChangeTracker(
      (change) => reports.push(change),
      () => layers,
    );
    const push = (next: GeoLibreLayer[]) => {
      layers = next;
      tracker.update(next);
    };
    return { tracker, reports, push };
  }

  it("uses a debounce quiet period of a quarter second by default", () => {
    assert.equal(EMBED_FEATURES_DEBOUNCE_MS, 250);
  });

  it("reports the feature count after a geojson change, once the quiet period passes", () => {
    const { reports, push } = setup();
    push([geo("a", point(1))]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    reports.length = 0;
    push([geo("a", point(1), point(2), point(3))]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS - 1);
    assert.equal(reports.length, 0, "must wait out the quiet period");
    mock.timers.tick(1);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 3 }]);
  });

  it("collapses a burst of changes into one report with the latest count", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    for (let count = 2; count <= 6; count++) {
      push([geo("a", ...Array.from({ length: count }, (_, i) => point(i)))]);
      mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS - 1);
    }
    assert.equal(reports.length, 0, "each change restarts the quiet period");
    mock.timers.tick(1);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 6 }]);
  });

  it("debounces each layer independently", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1)), geo("b", point(1))]);
    const a = geo("a", point(1), point(2));
    push([a, geo("b", point(1))]);
    mock.timers.tick(100);
    push([a, geo("b", point(1), point(2), point(3))]);
    mock.timers.tick(150);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 2 }]);
    mock.timers.tick(100);
    assert.deepEqual(reports, [
      { layerId: "a", featureCount: 2 },
      { layerId: "b", featureCount: 3 },
    ]);
  });

  it("reports a layer that first appears with features (the first drawing)", () => {
    const { reports, push } = setup();
    push([]);
    push([geo("sketches", point(1))]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, [{ layerId: "sketches", featureCount: 1 }]);
  });

  it("stays silent for a layer that appears without features", () => {
    const { reports, push } = setup();
    push([layer({ id: "dem", type: "cog" as GeoLibreLayer["type"] })]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, []);
  });

  it("reports features that arrive late on a known layer", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([layer({ id: "late", type: "geojson" })]);
    push([geo("late", point(1), point(2))]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, [{ layerId: "late", featureCount: 2 }]);
  });

  it("does not report a change that leaves the geojson reference alone", () => {
    const { tracker, reports, push } = setup();
    const first = geo("a", point(1));
    tracker.reset([first]);
    push([{ ...first, name: "Renamed", visible: false }]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, []);
  });

  it("reports a removal at once with removed: true, and drops a report still waiting", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    push([geo("a", point(1), point(2))]);
    push([]);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 0, removed: true }]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.equal(reports.length, 1, "the pending change must not fire after removal");
  });

  it("does not report the removal of a layer that never held features", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([layer({ id: "dem", type: "cog" as GeoLibreLayer["type"] })]);
    push([]);
    assert.deepEqual(reports, []);
  });

  it("reports a layer whose geojson is cleared as count 0 and drops a waiting report", () => {
    const { tracker, reports, push } = setup();
    const noGeojson = layer({ id: "a", type: "geojson" });
    tracker.reset([geo("a", point(1))]);
    push([geo("a", point(1), point(2))]);
    push([noGeojson]);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 0 }]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.equal(reports.length, 1, "the pending change must not fire after the clear");
  });

  it("still reports the removal of a layer that was cleared before", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    push([layer({ id: "a", type: "geojson" })]);
    reports.length = 0;
    push([]);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 0, removed: true }]);
  });

  it("reports a re-added layer as a change", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    push([]);
    reports.length = 0;
    push([geo("a", point(1), point(2))]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 2 }]);
  });

  it("reports the empty state after the last feature is deleted", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    push([geo("a")]);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, [{ layerId: "a", featureCount: 0 }]);
  });

  it("reset re-baselines without reporting (a project load) and cancels pending reports", () => {
    const { tracker, reports, push } = setup();
    tracker.reset([geo("a", point(1))]);
    push([geo("a", point(1), point(2))]);
    const replaced = [geo("b", point(9))];
    tracker.reset(replaced);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, [], "neither the stale change nor the replaced layers report");
    tracker.update(replaced);
    mock.timers.tick(EMBED_FEATURES_DEBOUNCE_MS);
    assert.deepEqual(reports, []);
  });
});

describe("parseEmbedRequest: addLayer video source.urls scheme validation", () => {
  it("blocks dangerous URL schemes and leading C0 controls inside source.urls", () => {
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "\u0001data:video/mp4;base64,AAAA",
    ]) {
      const result = parseEmbedRequest(
        message(
          "addLayer",
          {
            spec: {
              id: "vid",
              name: "Video",
              type: "video",
              source: {
                type: "video",
                urls: [badUrl],
                coordinates: [
                  [0, 1],
                  [1, 1],
                  [1, 0],
                  [0, 0],
                ],
              },
            },
          },
          { requestId: "r-vid" },
        ),
      );
      assert.ok(result && "error" in result, `expected ${JSON.stringify(badUrl)} to be blocked`);
      assert.match((result as { error: string }).error, /blocked URL scheme|scheme/i);
      assert.equal((result as { requestId: string | null }).requestId, "r-vid");
    }
  });

  it("accepts a video layer with an HTTPS source.urls entry", () => {
    const result = parseEmbedRequest(
      message(
        "addLayer",
        {
          spec: {
            id: "vid-ok",
            name: "Video",
            type: "video",
            source: {
              type: "video",
              urls: ["https://cdn.example/clip.mp4"],
              coordinates: [
                [0, 1],
                [1, 1],
                [1, 0],
                [0, 0],
              ],
            },
          },
        },
        { requestId: "r-vid-ok" },
      ),
    );
    assert.ok(result && "command" in result, "expected HTTPS video layer spec to be accepted");
    assert.equal(result.command.type, "addLayer");
    assert.equal(result.requestId, "r-vid-ok");

    const missingCoords = parseEmbedRequest(
      message(
        "addLayer",
        {
          spec: {
            id: "vid-no-coords",
            name: "Video",
            type: "video",
            source: {
              type: "video",
              url: "https://cdn.example/clip.mp4",
              urls: ["https://cdn.example/clip.mp4"],
            },
          },
        },
        { requestId: "r-vid-no-coords" },
      ),
    );
    assert.ok(
      missingCoords && "error" in missingCoords,
      "expected video layer without valid corner coordinates to be rejected",
    );
    assert.equal(missingCoords.requestId, "r-vid-no-coords");
  });
});
