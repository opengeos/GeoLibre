import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  DEFAULT_RAMP,
  legacyReversed,
  opacityRangeFromBreaks,
  rangeFromBreaks,
  readBandCount,
  readBandNames,
  readRasterState,
  sameExtent,
} from "../apps/geolibre-desktop/src/components/panels/raster-symbology/raster-state";
import {
  describeTool,
  loadStored,
  saveStored,
  voiceStatusKey,
} from "../apps/geolibre-desktop/src/components/panels/assistant-panel/assistant-helpers";
import { createLazyGeoArrowFeatureMap } from "../apps/geolibre-desktop/src/components/panels/attribute-table/lazy-geoarrow-feature-map";
import {
  enqueueAmbientEndpointReconcile,
  OPEN_SETTINGS_EVENT,
  SECTION_GATE,
  SECTION_ITEMS,
} from "../apps/geolibre-desktop/src/components/layout/settings/settings-sections";

function makeRasterLayer(metadata: Record<string, unknown>): GeoLibreLayer {
  return {
    id: "raster-1",
    name: "Elevation",
    type: "cog",
    visible: true,
    opacity: 1,
    source: {},
    style: { ...DEFAULT_LAYER_STYLE },
    metadata,
  };
}

describe("Pillar 5 decomposition: raster-state helpers", () => {
  it("normalizes default raster state and migrates legacy reversed flag", () => {
    const empty = readRasterState(makeRasterLayer({}));
    assert.equal(empty.mode, "single");
    assert.deepEqual(empty.bands, [1]);
    assert.equal(empty.colormap, DEFAULT_RAMP);
    assert.equal(empty.reversed, false);
    assert.equal(empty.nodata, "auto");
    assert.equal(empty.stretch, "linear");
    assert.equal(empty.gamma, 1);

    const legacy = makeRasterLayer({ rasterSymbology: { reversed: true } });
    assert.equal(legacyReversed(legacy), true);
    assert.equal(readRasterState(legacy).reversed, true);

    const configured = readRasterState(
      makeRasterLayer({
        rasterState: {
          mode: "rgb",
          bands: [4, 3, 2],
          colormap: "plasma",
          rescale: [
            [0, 3000],
            [0, 2500],
            [0, 2000],
          ],
          nodata: -9999,
          stretch: "sqrt",
          gamma: 1.5,
          resampling: "nearest",
          viewportStretchAuto: true,
          viewportStretchMethod: "percentile",
        },
      }),
    );
    assert.equal(configured.mode, "rgb");
    assert.deepEqual(configured.bands, [4, 3, 2]);
    assert.equal(configured.nodata, -9999);
    assert.equal(configured.stretch, "sqrt");
    assert.equal(configured.gamma, 1.5);
    assert.equal(configured.resampling, "nearest");
    assert.equal(configured.viewportStretchAuto, true);
  });

  it("extracts band counts, band names, break ranges, and exact extent equality", () => {
    const layer = makeRasterLayer({
      bandCount: 4,
      bandNames: [
        [1, "Red"],
        [2, "Green"],
        ["bad", "ignored"],
        [4, "NIR"],
      ],
    });
    assert.equal(readBandCount(layer), 4);
    assert.equal(readBandCount(makeRasterLayer({ bandCount: 0 })), null);
    const names = readBandNames(layer);
    assert.equal(names.get(1), "Red");
    assert.equal(names.get(4), "NIR");
    assert.equal(names.size, 3);

    assert.deepEqual(rangeFromBreaks([10, 20, 50]), [[10, 50]]);
    assert.deepEqual(opacityRangeFromBreaks([0, 100]), [0, 100]);
    assert.equal(opacityRangeFromBreaks([5]), undefined);
    assert.equal(opacityRangeFromBreaks([5, 5]), undefined);

    assert.equal(sameExtent([-10, -20, 10, 20], [-10, -20, 10, 20]), true);
    assert.equal(sameExtent([-10, -20, 10, 21], [-10, -20, 10, 20]), false);
    assert.equal(sameExtent(null, [-10, -20, 10, 20]), false);
  });
});

describe("Pillar 5 decomposition: assistant-helpers", () => {
  it("describes SQL and generic tool payloads safely", () => {
    assert.equal(
      describeTool("run_sql", { sql: "SELECT count(*) FROM parks" }),
      "SELECT count(*) FROM parks",
    );
    assert.equal(describeTool("zoom_to", { layerId: "l1" }), '{"layerId":"l1"}');
    assert.equal(describeTool("noop", {}), "");
    assert.equal(describeTool("noop", null), "");

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(describeTool("bad", cyclic), "");
  });

  it("maps voice status and mode to the expected i18n key", () => {
    assert.equal(voiceStatusKey("executing", "push-to-talk"), "assistant.voice.working");
    assert.equal(voiceStatusKey("speaking", "open-mic"), "assistant.voice.speaking");
    assert.equal(voiceStatusKey("listening", "push-to-talk"), "assistant.voice.releaseToSend");
    assert.equal(voiceStatusKey("listening", "open-mic"), "assistant.voice.listening");
  });

  it("handles localStorage helpers safely when window is unavailable or storage throws", () => {
    assert.equal(loadStored("missing-key"), null);
    assert.doesNotThrow(() => saveStored("missing-key", "value"));

    const backing = new Map<string, string>();
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => backing.get(key) ?? null,
          setItem: (key: string, value: string) => {
            backing.set(key, value);
          },
        },
      },
    });
    try {
      saveStored("geolibre.assistant.profileId", "anthropic-1");
      assert.equal(loadStored("geolibre.assistant.profileId"), "anthropic-1");
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
      }
    }

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: () => {
            throw new Error("SecurityError");
          },
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
        },
      },
    });
    try {
      assert.equal(loadStored("geolibre.assistant.profileId"), null);
      assert.doesNotThrow(() => saveStored("geolibre.assistant.profileId", "x"));
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
      }
    }
  });
});

describe("Pillar 5 decomposition: createLazyGeoArrowFeatureMap", () => {
  it("materializes and caches features lazily by featureId", () => {
    const batch = featureCollectionToGeoArrow({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "f-a",
          geometry: { type: "Point", coordinates: [-83.92, 35.96] },
          properties: { name: "Knoxville" },
        },
        {
          type: "Feature",
          id: "f-b",
          geometry: { type: "Point", coordinates: [-86.78, 36.16] },
          properties: { name: "Nashville" },
        },
      ],
    });
    assert.ok(batch, "expected GeoArrowBatch");

    const map = createLazyGeoArrowFeatureMap(batch, [{ featureId: "f-a" }, { featureId: "f-b" }]);
    assert.equal(map.size, 2);
    assert.equal(map.has("f-a"), true);
    assert.equal(map.has("missing"), false);

    const first = map.get("f-a");
    assert.equal(first?.properties?.name, "Knoxville");
    assert.strictEqual(map.get("f-a"), first, "second lookup should return cached reference");
    assert.equal(map.get("missing"), undefined);

    const keys = [...map.keys()];
    assert.deepEqual(keys, ["f-a", "f-b"]);
    const entries = [...map.entries()];
    assert.equal(entries.length, 2);
    assert.equal(entries[1][1].properties?.name, "Nashville");

    const seen: string[] = [];
    map.forEach((feature, id) => {
      seen.push(`${id}:${String(feature.properties?.name)}`);
    });
    assert.deepEqual(seen, ["f-a:Knoxville", "f-b:Nashville"]);
  });
});

describe("Pillar 5 decomposition: settings-sections", () => {
  it("exposes section definitions and serializes ambient endpoint reconciliation", async () => {
    assert.equal(OPEN_SETTINGS_EVENT, "geolibre:open-settings");
    assert.ok(SECTION_ITEMS.some((item) => item.id === "startup"));
    assert.equal(SECTION_GATE.cloudStorage, "settings.cloudStorage");

    const order: string[] = [];
    const first = enqueueAmbientEndpointReconcile(async () => {
      order.push("first-start");
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push("first-end");
      throw new Error("expected failure");
    });
    const second = enqueueAmbientEndpointReconcile(async () => {
      order.push("second-start");
      order.push("second-end");
      return 42;
    });

    await assert.rejects(first, /expected failure/);
    assert.equal(await second, 42);
    assert.deepEqual(order, ["first-start", "first-end", "second-start", "second-end"]);
  });
});
