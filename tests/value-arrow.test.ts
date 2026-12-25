import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createExpression, featureFilter } from "@maplibre/maplibre-gl-style-spec";
import {
  DEFAULT_LAYER_STYLE,
  VALUE_ARROW_STEPS,
  valueArrowOutline,
  valueArrowRotation,
  valueArrowSettings,
  valueArrowStep,
  valueArrowSvg,
  type GeoLibreLayer,
  type LayerStyle,
  type ValueArrowSettings,
} from "@geolibre/core";
import type { Feature, FeatureCollection } from "geojson";
import {
  buildValueArrowPoints,
  generatedGeometryForStyle,
  VALUE_ARROW_BEARING_PROPERTY,
  VALUE_ARROW_VALUE_PROPERTY,
} from "../packages/map/src/derived-geometry";
import { generatedImageFactory } from "../packages/map/src/generated-images";
import { buildTileIndex, encodeTile } from "../packages/map/src/geojson-vt-index";
import { removeUnusedValueArrowImages, valueArrowSymbol } from "../packages/map/src/value-arrows";

function arrowStyle(patch: Partial<LayerStyle> = {}): LayerStyle {
  return {
    ...DEFAULT_LAYER_STYLE,
    geometryGenerator: "arrow",
    geometryGeneratorArrowProperty: "change",
    ...patch,
  };
}

function settingsOf(patch: Partial<LayerStyle> = {}): ValueArrowSettings {
  const settings = valueArrowSettings(arrowStyle(patch));
  assert.ok(settings);
  return settings;
}

function points(properties: Record<string, unknown>[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: properties.map((entry, index) => ({
      type: "Feature",
      properties: entry,
      geometry: { type: "Point", coordinates: [index, 0] },
    })),
  };
}

const WIND: Partial<LayerStyle> = {
  geometryGeneratorArrowProperty: "speed",
  geometryGeneratorArrowDirection: "bearing",
  geometryGeneratorArrowBearingProperty: "from",
};

describe("valueArrowSettings", () => {
  it("is null while the style draws no arrows", () => {
    for (const patch of [
      { geometryGenerator: "centroid" },
      { geometryGeneratorArrowProperty: "" },
      { geometryGeneratorArrowMaxValue: 0 },
      { geometryGeneratorArrowMaxValue: -5 },
      { geometryGeneratorArrowMaxValue: Number.NaN },
      { geometryGeneratorArrowMaxLength: 0 },
      // The bearing field is still to be chosen.
      { ...WIND, geometryGeneratorArrowBearingProperty: "" },
    ] as Partial<LayerStyle>[]) {
      assert.equal(valueArrowSettings(arrowStyle(patch)), null, JSON.stringify(patch));
    }
  });

  it("reads a style saved before arrows existed as drawing none", () => {
    assert.equal(valueArrowSettings({ fillColor: "#ff0000" } as LayerStyle), null);
  });

  it("bounds the sizes and falls back from colors it cannot read", () => {
    const settings = settingsOf({
      geometryGeneratorArrowMaxValue: 1e30,
      geometryGeneratorArrowMaxLength: 5000,
      geometryGeneratorArrowWidth: 500,
      geometryGeneratorArrowPositiveColor: "ABCDEF",
      geometryGeneratorArrowNegativeColor: "rgb(1, 2, 3)",
    });
    assert.equal(settings.maxValue, 1e18);
    assert.equal(settings.maxLength, 200);
    assert.equal(settings.width, 20);
    // JavaScript writes 1e-7 with a dash, which is what separates the parts of an image id.
    assert.equal(settingsOf({ geometryGeneratorArrowMaxLength: 1e-7 }).maxLength, 1);
    assert.equal(settings.positiveColor, "#abcdef");
    assert.equal(settings.negativeColor, DEFAULT_LAYER_STYLE.geometryGeneratorArrowNegativeColor);
    // A project edited by hand can hold anything.
    assert.equal(
      settingsOf({ geometryGeneratorArrowPositiveColor: 12345 as never }).positiveColor,
      DEFAULT_LAYER_STYLE.geometryGeneratorArrowPositiveColor,
    );
  });

  it("uses the bearing field for the bearing direction only", () => {
    const bearing = settingsOf(WIND);
    assert.equal(bearing.bearingProperty, "from");
    assert.equal(
      settingsOf({ ...WIND, geometryGeneratorArrowDirection: "sides" }).bearingProperty,
      null,
    );
  });
});

describe("arrow length and direction", () => {
  it("grows in proportion to the value's size and stops at the longest arrow", () => {
    const settings = settingsOf({ geometryGeneratorArrowMaxValue: 40 });
    const steps = [0, 10, -10, 20, 40, 400].map((value) => valueArrowStep(settings, value));
    const full = VALUE_ARROW_STEPS;
    assert.deepEqual(steps, [0, full / 4, full / 4, full / 2, full, full]);
  });

  it("turns a negative value the other way", () => {
    const turns = (patch: Partial<LayerStyle>) =>
      [5, -5].map((value) => valueArrowRotation(settingsOf(patch), value));
    assert.deepEqual(turns({ geometryGeneratorArrowDirection: "sides" }), [60, -60]);
    assert.deepEqual(turns({ geometryGeneratorArrowDirection: "vertical" }), [0, 180]);
    assert.deepEqual(turns(WIND), [0, 180]);
  });

  it("points against a bearing that names where the flow comes from", () => {
    const settings = settingsOf({ ...WIND, geometryGeneratorArrowBearingFrom: true });
    assert.equal(valueArrowRotation(settings, 5), 180);
  });
});

describe("arrow shape", () => {
  it("has a tip at its length and a shaft narrower than its head, however short", () => {
    for (const length of [0.25, 1.5, 6, 48, 200]) {
      for (const width of [1, 3, 20]) {
        const outline = valueArrowOutline(length, width);
        const name = `${length} x ${width}`;
        const tip = outline.reduce((top, corner) => (corner[1] < top[1] ? corner : top));
        assert.deepEqual(tip, [0, -length], name);
        const tail = outline.filter(([, y]) => y === 0).map(([x]) => x);
        const neck = outline.filter(([, y]) => y !== 0 && y !== -length).map(([x]) => x);
        assert.equal(tail.length, 2, name);
        assert.ok(Math.max(...neck) > Math.max(...tail), name);
        assert.ok(Math.max(...neck) * 2 < length, `${name}: the head is longer than it is wide`);
      }
    }
  });

  it("fills the image in a legend, with room for its light edge", () => {
    const svg = valueArrowSvg(48, 3, "#2563eb", 60);
    assert.match(svg, /width="50" height="50" viewBox="-25 -25 50 50"/);
    assert.match(svg, /rotate\(60\)/);
    assert.match(svg, /fill="#2563eb"/);
    const ys = polygonPoints(svg).map(([, y]) => y);
    assert.deepEqual([Math.min(...ys), Math.max(...ys)], [-24, 24]);
    // A dark arrow would be lost on the legend of the dark theme.
    assert.match(svg, /stroke="rgba\(255,255,255,0\.9\)" stroke-width="2"/);
  });

  it("keeps its tail in the middle of the image on a map", () => {
    const svg = valueArrowSvg(48, 3, "#2563eb", 0, true);
    // Room for the arrow and its light edge in every direction.
    assert.match(svg, /width="98" height="98" viewBox="-49 -49 98 98"/);
    const ys = polygonPoints(svg).map(([, y]) => y);
    assert.deepEqual([Math.min(...ys), Math.max(...ys)], [-48, 0]);
    assert.match(svg, /paint-order="stroke"/);
  });
});

function polygonPoints(svg: string): number[][] {
  const [, list] = svg.match(/points="([^"]+)"/) ?? [];
  return list.split(" ").map((pair) => pair.split(",").map(Number));
}

describe("buildValueArrowPoints", () => {
  it("starts an arrow at each feature's center, with its value as a number", () => {
    const collection: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "Alder", change: "12.5" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [2, 0],
                [2, 2],
                [0, 2],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };
    const [arrow] = buildValueArrowPoints(collection, settingsOf()).features;
    assert.deepEqual(arrow.geometry, { type: "Point", coordinates: [1, 1] });
    assert.deepEqual(arrow.properties, {
      [VALUE_ARROW_VALUE_PROPERTY]: 12.5,
      [VALUE_ARROW_BEARING_PROPERTY]: 0,
    });
  });

  it("leaves out features without a value", () => {
    const values = [4, 0, -4, null, "", "  ", "n/a", Number.NaN, undefined];
    const built = buildValueArrowPoints(points(values.map((change) => ({ change }))), settingsOf());
    assert.deepEqual(
      built.features.map((arrow) => arrow.properties?.[VALUE_ARROW_VALUE_PROPERTY]),
      [4, -4],
    );
  });

  it("leaves out features without a bearing, but not those that point north", () => {
    const built = buildValueArrowPoints(
      points([
        { speed: 5, from: 0 },
        { speed: 6, from: "270" },
        { speed: 7, from: null },
        { speed: 8 },
      ]),
      settingsOf(WIND),
    );
    assert.deepEqual(
      built.features.map((arrow) => arrow.properties?.[VALUE_ARROW_BEARING_PROPERTY]),
      [0, 270],
    );
  });

  it("keeps the arrows of a map tile when a number is too large for one", () => {
    const built = buildValueArrowPoints(
      points([
        { speed: 4, from: 90 },
        // No-data values, as text the way a CSV file gives them.
        { speed: "-3.4028234663852886e+38", from: 180 },
        { speed: "1.7e308", from: "1e20" },
      ]),
      settingsOf(WIND),
    );
    const steps = built.features.map((arrow) =>
      valueArrowStep(settingsOf(WIND), arrow.properties?.[VALUE_ARROW_VALUE_PROPERTY]),
    );
    assert.deepEqual(steps, [1, VALUE_ARROW_STEPS, VALUE_ARROW_STEPS]);
    const index = buildTileIndex(built, { cluster: false, clusterRadius: 50, clusterMaxZoom: 14 });
    assert.ok(encodeTile(index, 0, 0, 0).byteLength > 0);
  });

  it("derives again for another field, not for another scale or color", () => {
    const collection = points([{ change: 5, other: 7 }]);
    const first = buildValueArrowPoints(collection, settingsOf());
    assert.equal(
      buildValueArrowPoints(
        collection,
        settingsOf({
          geometryGeneratorArrowMaxValue: 7,
          geometryGeneratorArrowPositiveColor: "#000000",
        }),
      ),
      first,
    );
    const other = buildValueArrowPoints(
      collection,
      settingsOf({ geometryGeneratorArrowProperty: "other" }),
    );
    assert.equal(other.features[0].properties?.[VALUE_ARROW_VALUE_PROPERTY], 7);
  });

  it("draws nothing for a layer too large to derive shapes from", () => {
    const feature = points([{ change: 5 }]).features[0];
    const large: FeatureCollection = {
      type: "FeatureCollection",
      features: Array.from({ length: 50_001 }, () => feature),
    };
    assert.equal(buildValueArrowPoints(large, settingsOf()).features.length, 0);
  });

  it("is what a style with arrows generates", () => {
    const collection = points([{ change: 5 }]);
    assert.equal(
      generatedGeometryForStyle(collection, arrowStyle()),
      buildValueArrowPoints(collection, settingsOf()),
    );
    assert.equal(
      generatedGeometryForStyle(collection, arrowStyle({ geometryGeneratorArrowProperty: "" })),
      null,
    );
  });
});

describe("valueArrowSymbol", () => {
  // Evaluate the layer the way the map does, for one arrow point.
  function drawn(settings: ValueArrowSettings, value: number, bearing = 0) {
    const { filter, layout } = valueArrowSymbol(settings);
    const [arrow] = points([
      { [VALUE_ARROW_VALUE_PROPERTY]: value, [VALUE_ARROW_BEARING_PROPERTY]: bearing },
    ]).features;
    const evaluate = (key: "icon-image" | "icon-rotate" | "symbol-sort-key", type: string) => {
      const compiled = createExpression(layout[key] as never, `layers[0].layout.${key}`, {
        type,
        "property-type": "data-driven",
        expression: { interpolated: false, parameters: ["zoom", "feature"] },
      } as never);
      assert.equal(compiled.result, "success", JSON.stringify(compiled.value));
      return (
        compiled.value as unknown as { evaluate: (globals: unknown, feature: Feature) => unknown }
      ).evaluate({ zoom: 5 }, arrow);
    };
    return {
      visible: featureFilter(filter as never, "layers[0].filter").filter(
        { zoom: 5 } as never,
        arrow as never,
      ),
      image: evaluate("icon-image", "string") as string,
      rotation: evaluate("icon-rotate", "number"),
      order: evaluate("symbol-sort-key", "number") as number,
    };
  }

  it("picks the same length, color and direction as the legends", () => {
    for (const patch of [
      {},
      { geometryGeneratorArrowDirection: "vertical" },
      WIND,
    ] as Partial<LayerStyle>[]) {
      const settings = settingsOf({ ...patch, geometryGeneratorArrowMaxValue: 37 });
      for (const value of [-90, -37, -20.2, -0.6, -0.1, 0.1, 0.6, 3, 18.5, 36.9, 1e6]) {
        const arrow = drawn(settings, value, 250);
        const step = valueArrowStep(settings, value);
        const color = value < 0 ? settings.negativeColor : settings.positiveColor;
        assert.equal(arrow.visible, step > 0, `${value} is drawn`);
        assert.equal(arrow.rotation, 250 + valueArrowRotation(settings, value), `${value} turns`);
        assert.ok(arrow.image.endsWith(`-${step}`), `${value}: ${arrow.image}`);
        assert.ok(arrow.image.includes(color.slice(1)), `${value}: ${arrow.image}`);
      }
    }
  });

  it("names images the map can draw on demand", () => {
    const { image } = drawn(settingsOf(), 50);
    assert.ok(generatedImageFactory(image));
    assert.equal(generatedImageFactory("some-basemap-icon"), undefined);
  });

  it("draws no image larger than an arrow can be, whatever asks for it", () => {
    for (const id of [
      "geolibre-value-arrow-ff0000-100000-3-32",
      "geolibre-value-arrow-ff0000-200-3-1000",
      "geolibre-value-arrow-ff0000-48-100000-32",
      "geolibre-value-arrow-ff0000-48--100000-32",
      "geolibre-value-arrow-ff0000-48-0-32",
      "geolibre-value-arrow-ff0000-48-3-1.5",
      "geolibre-value-arrow-nothex-48-3-32",
      "geolibre-value-arrow-ff0000-",
    ]) {
      assert.equal(generatedImageFactory(id)!(), null, id);
    }
  });

  it("draws the whole arrow, with its tail where the map pins the image", (t) => {
    const corners: { x: number; y: number }[] = [];
    let matrix = [1, 0, 0, 1, 0, 0];
    const context = {
      setTransform: (...next: number[]) => {
        matrix = next;
      },
      lineTo: (x: number, y: number) =>
        corners.push({ x: matrix[0] * x + matrix[4], y: matrix[3] * y + matrix[5] }),
      beginPath() {},
      closePath() {},
      stroke() {},
      fill() {},
      getImageData: (_x: number, _y: number, width: number, height: number) => ({ width, height }),
    };
    const { document } = globalThis;
    t.after(() => Object.assign(globalThis, { document }));
    Object.assign(globalThis, {
      document: { createElement: () => ({ getContext: () => context }) },
    });

    const settings = settingsOf();
    const result = generatedImageFactory(drawn(settings, 50).image)!();
    assert.ok(result && !(result instanceof Promise));
    const { pixelRatio } = result;
    const image = result.image as { width: number; height: number };
    // Room on every side for the light edge, one pixel wide.
    for (const { x, y } of corners) {
      assert.ok(x >= pixelRatio && x <= image.width - pixelRatio, `x ${x} of ${image.width}`);
      assert.ok(y >= pixelRatio && y <= image.height - pixelRatio, `y ${y} of ${image.height}`);
    }
    const tail = Math.max(...corners.map(({ y }) => y));
    const tip = Math.min(...corners.map(({ y }) => y));
    assert.equal((tail - tip) / pixelRatio, settings.maxLength / 2);
    const { layout } = valueArrowSymbol(settings);
    assert.equal(layout["icon-anchor"], "bottom");
    assert.deepEqual(layout["icon-offset"], [0, (image.height - tail) / pixelRatio]);
  });

  it("leaves a map only the images in use once it holds many", () => {
    const marker = "geolibre-marker-circle-ff0000-12";
    const images = new Set([marker]);
    let removed = () => {};
    const map = {
      hasImage: (id: string) => images.has(id),
      listImages: () => [...images],
      removeImage: (id: string) => {
        assert.ok(images.delete(id), `${id} is removed once`);
        removed();
      },
    };
    const layer = (color: string) =>
      ({
        style: arrowStyle({ geometryGeneratorArrowPositiveColor: color }),
      }) as unknown as GeoLibreLayer;
    const imagesOf = (color: string) =>
      Array.from(
        { length: VALUE_ARROW_STEPS },
        (_, step) =>
          drawn(
            settingsOf({ geometryGeneratorArrowPositiveColor: color }),
            (100 * (step + 1)) / VALUE_ARROW_STEPS,
          ).image,
      );
    const other = "#00ff00";
    for (const id of imagesOf(other)) images.add(id);
    let color = "";
    // One layer's color is dragged through many shades beside another layer.
    for (let shade = 16; shade < 116; shade += 1) {
      color = `#0000${shade.toString(16)}`;
      for (const id of imagesOf(color)) images.add(id);
      const layers = [layer(color), layer(other)];
      // A listener on the map can sync the layers again after any removal.
      removed = () => removeUnusedValueArrowImages(map, layers);
      removeUnusedValueArrowImages(map, layers);
      assert.ok(images.size < 300, `${images.size} images`);
    }
    for (const id of [marker, ...imagesOf(other), ...imagesOf(color)])
      assert.ok(images.has(id), id);
  });

  it("draws short arrows over long ones", () => {
    assert.ok(drawn(settingsOf(), 10).order > drawn(settingsOf(), -90).order);
  });

  it("turns with the map only when an arrow has a bearing", () => {
    const alignment = (patch: Partial<LayerStyle>) =>
      valueArrowSymbol(settingsOf(patch)).layout["icon-rotation-alignment"];
    assert.equal(alignment(WIND), "map");
    assert.equal(alignment({ geometryGeneratorArrowDirection: "sides" }), "viewport");
    assert.equal(alignment({ geometryGeneratorArrowDirection: "vertical" }), "viewport");
  });
});
