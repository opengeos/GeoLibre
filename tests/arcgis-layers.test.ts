import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BLANK_BASEMAP, DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import {
  arcgisRasterEffect,
  arcgisUnsupportedStyleSettings,
  isArcgisRasterPlan,
  ARCGIS_BASE_FIELD,
  ARCGIS_BEARING_FIELD,
  ARCGIS_HEIGHT_FIELD,
  ARCGIS_ID_FIELD,
  ARCGIS_LABEL_FIELD,
  ARCGIS_SYMBOL_FIELD,
  compileArcgisLayer,
  cssToArcgisColor,
  featurePassesFilters,
  filterToSql,
  geometryContainsPoint,
  isArcgisPluginLayer,
  isMarkerPlaceholder,
  isArcgisSupportedLayer,
  scaleToZoom,
  webTileTemplate,
  wmsLayerFromTemplate,
  zoomRangeToScales,
  zoomToScale,
} from "../packages/map/src/arcgis-layers";
import { planArcgisBasemap } from "../packages/map/src/arcgis-basemap";
import { geojsonLayer } from "./helpers/layer-fixtures";

// The compiler is pure: it never touches the SDK, so these tests exercise the
// translation from store layers to the plain plans the engine instantiates —
// which layer kinds have a translation, how the per-feature symbology is baked
// into the features, and how templates and colours are rewritten.

const mixed = geojsonLayer({
  geojson: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "poly",
        properties: { kind: "park", name: "Green" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      },
      {
        type: "Feature",
        properties: { kind: "road", name: "Main" },
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [2, 2],
          ],
        },
      },
      {
        type: "Feature",
        properties: { kind: "stop", name: "A" },
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [3, 3],
            [4, 4],
          ],
        },
      },
    ],
  },
});

describe("ArcGIS scale and colour conversions", () => {
  it("round-trips MapLibre zooms through the SDK's scale denominators", () => {
    assert.ok(Math.abs(zoomToScale(0) - 591657527.591555) < 1e-3);
    assert.ok(Math.abs(scaleToZoom(zoomToScale(12.5)) - 12.5) < 1e-9);
    // 0 lifts a bound; only a restricted range produces a scale.
    assert.deepEqual(zoomRangeToScales(0, 24), { minScale: 0, maxScale: 0 });
    const scales = zoomRangeToScales(5, 15);
    assert.ok(scales.minScale > scales.maxScale && scales.maxScale > 0);
  });
  it("parses the colour forms the style engine and the Style panel produce", () => {
    assert.deepEqual(cssToArcgisColor("#ff0000"), [255, 0, 0, 1]);
    assert.deepEqual(cssToArcgisColor("#f00", 0.5), [255, 0, 0, 0.5]);
    assert.deepEqual(cssToArcgisColor("#00ff0080"), [0, 255, 0, 128 / 255]);
    assert.deepEqual(cssToArcgisColor("rgba(1, 2, 3, 0.25)", 0.5), [1, 2, 3, 0.125]);
    assert.deepEqual(cssToArcgisColor("rgb(10,20,30)"), [10, 20, 30, 1]);
    assert.deepEqual(cssToArcgisColor("nonsense", 0.3), [0, 0, 0, 0.3]);
  });
});

describe("ArcGIS tile and WMS templates", () => {
  it("rewrites {z}/{x}/{y} into the SDK's placeholders and expands subdomains", () => {
    assert.deepEqual(webTileTemplate("https://t.example/{z}/{x}/{y}.png"), {
      urlTemplate: "https://t.example/{level}/{col}/{row}.png",
    });
    assert.deepEqual(webTileTemplate("https://{s}.t.example/{z}/{x}/{y}.png"), {
      urlTemplate: "https://{subDomain}.t.example/{level}/{col}/{row}.png",
      subDomains: ["a", "b", "c"],
    });
    assert.deepEqual(webTileTemplate("https://{a-d}.t.example/{z}/{x}/{y}.png").subDomains, [
      "a",
      "b",
      "c",
      "d",
    ]);
  });
  it("rejects placeholders the SDK cannot express", () => {
    assert.throws(() => webTileTemplate("https://t.example/{z}/{x}/{-y}.png"), /not supported/);
    assert.throws(() => webTileTemplate("https://t.example/{quadkey}.png"), /not supported/);
    assert.throws(() => webTileTemplate("https://t.example/tile.png"), /no \{z\}/);
  });
  it("splits a GetMap template into the SDK's WMS description", () => {
    const wms = wmsLayerFromTemplate(
      "https://wms.example/ows?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&LAYERS=a,b&STYLES=&FORMAT=image/png&TRANSPARENT=true&CRS=EPSG:3857&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}&TIME=2024-01-01",
    );
    assert.equal(wms.url, "https://wms.example/ows");
    assert.deepEqual(wms.sublayers, [{ name: "a" }, { name: "b" }]);
    assert.equal(wms.version, "1.3.0");
    assert.equal(wms.imageFormat, "image/png");
    assert.equal(wms.imageTransparency, true);
    assert.deepEqual(wms.customParameters, { TIME: "2024-01-01" });
    assert.throws(() => wmsLayerFromTemplate("https://wms.example/ows?SERVICE=WMS"), /no layers/);
  });
});

describe("ArcGIS GeoJSON compilation", () => {
  it("splits mixed geometry into one part per SDK geometry kind, exploding multipoints", () => {
    const plan = compileArcgisLayer(mixed);
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    assert.deepEqual(
      plan.parts.map((p) => p.geometryType),
      ["polygon", "polyline", "point"],
    );
    const points = plan.parts[2].features!.features;
    assert.equal(points.length, 2);
    // Both exploded points keep the feature's identity (its index, lacking an id).
    assert.ok(points.every((f) => f.properties?.[ARCGIS_ID_FIELD] === "2"));
    assert.equal(plan.parts[0].features!.features[0].properties?.[ARCGIS_ID_FIELD], "poly");
    // A single symbol per part collapses to a simple renderer.
    assert.equal(plan.parts[0].renderer.type, "simple");
    assert.equal(plan.opacity, 1);
    assert.equal(plan.visible, true);
    assert.equal(plan.zoomDependent, false);
  });
  it("bakes data-driven colours into a unique-value renderer over the symbol key", () => {
    const layer = geojsonLayer({
      ...mixed,
      style: {
        ...DEFAULT_LAYER_STYLE,
        vectorStyleMode: "categorized",
        vectorStyleProperty: "kind",
        vectorStyleStops: [
          { value: "park", color: "#00ff00" },
          { value: "stop", color: "#ff0000" },
        ],
      },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { kind: "park" },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            properties: { kind: "stop" },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
          {
            type: "Feature",
            properties: { kind: "stop" },
            geometry: { type: "Point", coordinates: [2, 2] },
          },
        ],
      },
    });
    const plan = compileArcgisLayer(layer);
    if (plan.kind !== "geojson") throw new Error("expected geojson");
    const [part] = plan.parts;
    assert.equal(part.renderer.type, "unique-value");
    if (part.renderer.type !== "unique-value") return;
    assert.equal(part.renderer.field, ARCGIS_SYMBOL_FIELD);
    assert.equal(part.renderer.uniqueValueInfos.length, 2);
    const colors = part.renderer.uniqueValueInfos.map((info) =>
      (info.symbol.color as number[]).slice(0, 3).join(","),
    );
    assert.deepEqual(colors.sort(), ["0,255,0", "255,0,0"]);
    // Every feature's key names one of the renderer's symbols.
    const keys = new Set(part.renderer.uniqueValueInfos.map((info) => info.value));
    assert.ok(
      part.features!.features.every((f) => keys.has(String(f.properties?.[ARCGIS_SYMBOL_FIELD]))),
    );
  });
  it("evaluates label text per feature and emits an Arcade label class", () => {
    const layer = geojsonLayer({
      ...mixed,
      style: {
        ...DEFAULT_LAYER_STYLE,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "name",
          transform: "uppercase",
        },
      },
    });
    const plan = compileArcgisLayer(layer);
    if (plan.kind !== "geojson") throw new Error("expected geojson");
    assert.equal(plan.parts[0].features!.features[0].properties?.[ARCGIS_LABEL_FIELD], "GREEN");
    const labeling = plan.parts[0].labelingInfo!;
    assert.equal(labeling[0].labelExpressionInfo.expression, `$feature.${ARCGIS_LABEL_FIELD}`);
    assert.equal(labeling[0].labelPlacement, "always-horizontal");
    // The default anchor is "center"; a bottom anchor puts the text above.
    assert.equal(plan.parts[2].labelingInfo![0].labelPlacement, "center-center");
    const anchored = compileArcgisLayer({
      ...layer,
      style: { ...layer.style, labels: { ...layer.style.labels, anchor: "bottom" } },
    });
    if (anchored.kind === "geojson")
      assert.equal(anchored.parts[2].labelingInfo![0].labelPlacement, "above-center");
    assert.equal(labeling[0].symbol.type, "text");
  });
  it("applies the layer's filters before handing features to the SDK", () => {
    const layer = geojsonLayer({
      ...mixed,
      embedFilter: ["==", ["get", "kind"], "road"],
    });
    const plan = compileArcgisLayer(layer);
    if (plan.kind !== "geojson") throw new Error("expected geojson");
    assert.deepEqual(
      plan.parts.map((p) => p.geometryType),
      ["polyline"],
    );
  });
  it("flags zoom-dependent symbology so the engine recompiles on zoom", () => {
    const layer = geojsonLayer({
      ...mixed,
      style: { ...DEFAULT_LAYER_STYLE, strokeWidthUnit: "meters", strokeWidth: 50 },
    });
    assert.equal(compileArcgisLayer(layer).zoomDependent, true);
  });
  it("stands in a marker placeholder for Style-panel markers and uses KML icons directly", () => {
    const points = geojsonLayer({
      style: {
        ...DEFAULT_LAYER_STYLE,
        markerEnabled: true,
        markerShape: "star",
        markerColor: "#ff0000",
      },
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
          {
            type: "Feature",
            properties: { __geolibre_kml_icon_url: "https://example.com/pin.png" },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
    });
    const plan = compileArcgisLayer(points);
    if (plan.kind !== "geojson") throw new Error("expected geojson");
    const [part] = plan.parts;
    assert.ok(part.markerStyle, "marker style travels with the part");
    if (part.renderer.type !== "unique-value") throw new Error("expected two symbols");
    const [marker, icon] = part.renderer.uniqueValueInfos.map((info) => info.symbol);
    assert.ok(isMarkerPlaceholder(marker));
    assert.equal((marker as { color: string }).color, "#ff0000");
    assert.equal((marker as { fallback: { type: string } }).fallback.type, "simple-marker");
    assert.equal(icon.type, "picture-marker");
    assert.equal(icon.url, "https://example.com/pin.png");
    // Without markers the point symbol is the plain circle.
    const plain = compileArcgisLayer(mixed);
    if (plain.kind === "geojson") assert.equal(plain.parts[2].markerStyle, undefined);
  });
  it("tests geometry against a point for the synchronous identify", () => {
    const square: import("geojson").Geometry = {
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
    };
    assert.equal(geometryContainsPoint(square, [1, 1], 0), true);
    assert.equal(geometryContainsPoint(square, [3, 1], 0), false);
    const donut: import("geojson").Geometry = {
      type: "Polygon",
      coordinates: [
        square.coordinates[0],
        [
          [0.5, 0.5],
          [1.5, 0.5],
          [1.5, 1.5],
          [0.5, 1.5],
          [0.5, 0.5],
        ],
      ],
    };
    assert.equal(geometryContainsPoint(donut, [1, 1], 0), false);
    const line: import("geojson").Geometry = {
      type: "LineString",
      coordinates: [
        [0, 0],
        [10, 0],
      ],
    };
    assert.equal(geometryContainsPoint(line, [5, 0.05], 0.1), true);
    assert.equal(geometryContainsPoint(line, [5, 0.5], 0.1), false);
    assert.equal(
      geometryContainsPoint(
        {
          type: "MultiPoint",
          coordinates: [
            [3, 3],
            [4, 4],
          ],
        },
        [4.01, 4],
        0.05,
      ),
      true,
    );
    assert.equal(featurePassesFilters(mixed, mixed.geojson!.features[0], 10), true);
    assert.equal(
      featurePassesFilters(
        { ...mixed, embedFilter: ["==", ["get", "kind"], "road"] },
        mixed.geojson!.features[0],
        10,
      ),
      false,
    );
  });
  it("probes support without processing features", () => {
    const plan = compileArcgisLayer(mixed, { probe: true });
    assert.equal(plan.kind, "geojson");
    if (plan.kind === "geojson") assert.equal(plan.parts.length, 0);
    assert.equal(isArcgisSupportedLayer(mixed), true);
  });
  it("draws a remote GeoJSON URL flat through the SDK's own fetch", () => {
    const layer = geojsonLayer({
      geojson: undefined,
      source: { type: "geojson", url: "https://example.com/data.geojson" },
    });
    const plan = compileArcgisLayer(layer);
    if (plan.kind !== "geojson") throw new Error("expected geojson");
    assert.equal(plan.parts.length, 3);
    assert.ok(plan.parts.every((p) => p.url === "https://example.com/data.geojson" && !p.features));
    assert.equal(plan.zoomDependent, false);
    const metres = compileArcgisLayer({
      ...layer,
      style: { ...DEFAULT_LAYER_STYLE, strokeWidthUnit: "meters", strokeWidth: 50 },
    });
    assert.equal(metres.zoomDependent, true);
  });
});

describe("ArcGIS raster colour effect and blend mode", () => {
  it("draws neutral sliders with no effect", () => {
    assert.equal(arcgisRasterEffect(DEFAULT_LAYER_STYLE), null);
  });
  it("turns the sliders into CSS filter functions", () => {
    assert.equal(
      arcgisRasterEffect({ ...DEFAULT_LAYER_STYLE, rasterSaturation: -1, rasterHueRotate: 90 }),
      "brightness(1) contrast(1) saturate(0) hue-rotate(90deg)",
    );
    // A 0.25-0.75 window is out = 0.5 * in + 0.25: half the contrast about mid-grey.
    assert.equal(
      arcgisRasterEffect({
        ...DEFAULT_LAYER_STYLE,
        rasterBrightnessMin: 0.25,
        rasterBrightnessMax: 0.75,
      }),
      "brightness(1) contrast(0.5) saturate(1) hue-rotate(0deg)",
    );
  });
  it("treats a tile archive as raster only when its tiles are", () => {
    const archive = (tileType: string) =>
      compileArcgisLayer(
        geojsonLayer({
          geojson: undefined,
          type: "pmtiles",
          source: { url: "https://x/a.pmtiles", tileType, sourceLayers: ["roads"] },
        }),
      );
    assert.equal(isArcgisRasterPlan(archive("raster")), true);
    assert.equal(isArcgisRasterPlan(archive("vector")), false);
  });
  it("carries the blend mode, with MapLibre's add as the SDK's plus", () => {
    const tiles = geojsonLayer({
      geojson: undefined,
      type: "xyz",
      source: { type: "raster", tiles: ["https://t/{z}/{x}/{y}.png"] },
    });
    assert.equal(compileArcgisLayer(tiles).blendMode, "normal");
    const add = compileArcgisLayer({
      ...tiles,
      style: { ...DEFAULT_LAYER_STYLE, blendMode: "add" },
    });
    assert.equal(add.blendMode, "plus");
    const multiply = compileArcgisLayer({
      ...tiles,
      style: { ...DEFAULT_LAYER_STYLE, blendMode: "multiply" },
    });
    assert.equal(multiply.blendMode, "multiply");
  });
});

describe("arcgisUnsupportedStyleSettings", () => {
  it("names nothing for a default style", () => {
    assert.deepEqual(arcgisUnsupportedStyleSettings(geojsonLayer({}), false), []);
  });
  it("names what no view draws, and what depends on the view", () => {
    const layer = geojsonLayer({
      style: {
        ...DEFAULT_LAYER_STYLE,
        lineDecoration: "arrow",
        invertedFillEnabled: true,
        pointRenderer: "cluster",
        extrusionEnabled: true,
        blendMode: "multiply",
      },
    });
    assert.deepEqual(arcgisUnsupportedStyleSettings(layer, false), ["extrusionFlat"]);
    assert.deepEqual(arcgisUnsupportedStyleSettings(layer, true), [
      "lineDecorationScene",
      "blendModeScene",
      "clusterScene",
    ]);
  });
});

describe("ArcGIS style companions", () => {
  const square = (x: number, y: number) => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [x, y],
        [x + 1, y],
        [x + 1, y + 1],
        [x, y + 1],
        [x, y],
      ],
    ],
  });
  const polygons = (style: Partial<typeof DEFAULT_LAYER_STYLE>) =>
    geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", id: "a", properties: { v: 1 }, geometry: square(0, 0) },
          { type: "Feature", id: "b", properties: { v: 2 }, geometry: square(5, 5) },
        ],
      },
      style: { ...DEFAULT_LAYER_STYLE, ...style },
    });
  const parts = (layer: GeoLibreLayer, scene = false) => {
    const plan = compileArcgisLayer(layer, { scene });
    assert.equal(plan.kind, "geojson");
    return plan.kind === "geojson" ? plan.parts : [];
  };

  it("draws an inverted fill as a world mask under outline-only features", () => {
    const [mask, features] = parts(polygons({ invertedFillEnabled: true }));
    assert.equal(mask.interactive, false);
    assert.equal(mask.geometryType, "polygon");
    const rings = (mask.features!.features[0].geometry as { coordinates: number[][][] })
      .coordinates;
    // The world ring clamped to Web Mercator, both features cut out.
    assert.ok(rings[0].every(([, lat]) => Math.abs(lat) <= 85.0512));
    assert.equal(rings.length, 3);
    const maskSymbol = mask.renderer.type === "simple" ? mask.renderer.symbol : null;
    assert.equal((maskSymbol?.outline as { style: string }).style, "none");
    assert.ok(((maskSymbol?.color as number[]) ?? [])[3] > 0);
    const fill = features.renderer.type === "simple" ? features.renderer.symbol : null;
    assert.deepEqual(fill?.color, [0, 0, 0, 0]);
    assert.notEqual((fill?.outline as { style: string }).style, "none");
    assert.equal(features.interactive, undefined);
  });

  it("adds generated geometry as non-interactive companion parts", () => {
    const hulls = parts(
      polygons({ geometryGenerator: "bounding-box", geometryGeneratorOpacity: 0.5 }),
    );
    assert.equal(hulls.length, 2);
    assert.equal(hulls[1].interactive, false);
    assert.equal(hulls[1].features!.features.length, 2);
    const symbol = hulls[1].renderer.type === "simple" ? hulls[1].renderer.symbol : null;
    assert.deepEqual(
      symbol?.color,
      cssToArcgisColor(DEFAULT_LAYER_STYLE.geometryGeneratorFillColor, 0.5),
    );
    const centroids = parts(
      polygons({
        geometryGenerator: "centroid",
        geometryGeneratorSizeProperty: "v",
        geometryGeneratorSizeMinValue: 1,
        geometryGeneratorSizeMaxValue: 2,
        geometryGeneratorSizeMinRadius: 4,
        geometryGeneratorSizeMaxRadius: 8,
      }),
    );
    const points = centroids[1];
    assert.equal(points.geometryType, "point");
    assert.equal(points.renderer.type, "unique-value");
    const sizes =
      points.renderer.type === "unique-value"
        ? points.renderer.uniqueValueInfos.map(({ symbol }) => symbol.size)
        : [];
    assert.deepEqual(sizes, ["8px", "16px"]);
    // Extrusion turns the generator off, as on the 2D map.
    assert.equal(
      parts(polygons({ geometryGenerator: "centroid", extrusionEnabled: true }), true).length,
      1,
    );
  });

  it("draws value arrows as one picture per length and color, short ones on top", () => {
    const layer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [5, -100, 100, 0, -100].map((change, index) => ({
          type: "Feature",
          properties: { change },
          geometry: { type: "Point", coordinates: [index, 0] },
        })),
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "change",
        geometryGeneratorArrowMaxLength: 64,
      },
    });
    const [, arrows, ...others] = parts(layer);
    assert.equal(others.length, 0);
    assert.equal(arrows.geometryType, "point");
    assert.equal(arrows.interactive, false);
    assert.deepEqual(
      arrows.features!.features.map((feature) => feature.properties),
      ["n32", "p32", "n32", "p2"].map((id) => ({ [ARCGIS_SYMBOL_FIELD]: id })),
    );
    assert.ok(arrows.renderer.type === "unique-value");
    assert.equal(arrows.renderer.visualVariables, undefined);
    const pictures = arrows.renderer.uniqueValueInfos.map(({ value, symbol }) => {
      const picture = symbol as unknown as Record<"type" | "url" | "width" | "height", string>;
      assert.equal(picture.type, "picture-marker");
      const [, svg] = picture.url.split(",");
      const [, turn] = decodeURIComponent(svg).match(/rotate\(([^)]+)\)/) ?? [];
      return [value, picture.width, picture.height, turn];
    });
    // The arrow starts in the middle, so a picture is twice as wide as it is long.
    assert.deepEqual(pictures, [
      ["p2", "10px", "10px", "60"],
      ["n32", "130px", "130px", "-60"],
      ["p32", "130px", "130px", "60"],
    ]);

    // Lengths above 99px stay proportional inside ArcGIS's 200px picture-marker cap.
    const cappedLayer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [50, 100].map((change, index) => ({
          type: "Feature",
          properties: { change },
          geometry: { type: "Point", coordinates: [index, 0] },
        })),
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "change",
        geometryGeneratorArrowMaxLength: 200,
      },
    });
    const [, cappedArrows] = parts(cappedLayer);
    assert.ok(cappedArrows.renderer.type === "unique-value");
    assert.deepEqual(
      cappedArrows.renderer.uniqueValueInfos.map(({ value, symbol }) => {
        const picture = symbol as unknown as Record<"width" | "height", string>;
        return [value, picture.width, picture.height];
      }),
      [
        ["p16", "101px", "101px"],
        ["p32", "200px", "200px"],
      ],
    );
  });

  it("turns value arrows by a field when they have a bearing", () => {
    const layer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [
          { speed: 9, from: 270 },
          { speed: -9, from: 270 },
        ].map((properties) => ({
          type: "Feature",
          properties,
          geometry: { type: "Point", coordinates: [0, 0] },
        })),
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "speed",
        geometryGeneratorArrowDirection: "bearing",
        geometryGeneratorArrowBearingProperty: "from",
        geometryGeneratorArrowBearingFrom: true,
      },
    });
    const [, arrows] = parts(layer);
    // From the west blows to the east, and a negative value turns around.
    assert.deepEqual(
      arrows.features!.features.map((feature) => feature.properties?.[ARCGIS_BEARING_FIELD]),
      [270 + 180, 270 + 360],
    );
    assert.deepEqual(arrows.renderer.visualVariables, [
      { type: "rotation", rotationType: "geographic", field: ARCGIS_BEARING_FIELD },
    ]);
    // Upright in the picture, since the field turns it.
    const [info] = arrows.renderer.type === "unique-value" ? arrows.renderer.uniqueValueInfos : [];
    assert.match(
      decodeURIComponent((info.symbol as unknown as { url: string }).url),
      /rotate\(0\)/,
    );
  });

  it("hides generated centroids whose proportional radius is 0", () => {
    const [, points] = parts(
      polygons({
        geometryGenerator: "centroid",
        geometryGeneratorSizeProperty: "v",
        geometryGeneratorSizeMinValue: 1,
        geometryGeneratorSizeMaxValue: 2,
        geometryGeneratorSizeMinRadius: 0,
        geometryGeneratorSizeMaxRadius: 8,
      }),
    );
    // Feature `a` (v = 1) maps to 0 px and is left out, as on the 2D map.
    assert.equal(points.features!.features.length, 1);
  });

  it("reuses the derived geometry of a filtered layer across compiles", () => {
    const layer: GeoLibreLayer = {
      ...polygons({ invertedFillEnabled: true }),
      embedFilter: ["==", ["get", "v"], 1],
    };
    const mask = () => parts(layer)[0].features!.features[0].geometry;
    const first = mask();
    // One hole: the filter dropped feature `b`.
    assert.equal((first as { coordinates: unknown[] }).coordinates.length, 2);
    assert.equal(mask(), first);
  });

  it("decorates lines and outlines with a CIM marker line on a flat map", () => {
    const layer = geojsonLayer({
      ...mixed,
      style: { ...DEFAULT_LAYER_STYLE, lineDecoration: "arrow", lineDecorationColor: "#ff0000" },
    });
    const flat = parts(layer);
    const kinds = flat.map(
      (part) => `${part.geometryType}${part.interactive === false ? "*" : ""}`,
    );
    assert.deepEqual(kinds, ["polygon", "polyline", "polyline*", "point"]);
    const decoration = flat[2];
    // The line and the polygon's outline.
    assert.equal(decoration.features!.features.length, 2);
    const symbol = decoration.renderer.type === "simple" ? decoration.renderer.symbol : null;
    assert.equal(symbol?.type, "cim");
    const marker = (symbol?.data as { symbol: { symbolLayers: Record<string, unknown>[] } }).symbol
      .symbolLayers[0];
    assert.equal((marker.markerPlacement as { angleToLine: boolean }).angleToLine, true);
    assert.match(JSON.stringify(marker), /\[255,0,0,255\]/);
    // A SceneView does not draw CIM line symbols.
    assert.equal(parts(layer, true).length, 3);
  });

  it("labels de-duplicated points from their own part", () => {
    const point = (id: string, name: string) => ({
      type: "Feature" as const,
      id,
      properties: { name },
      geometry: { type: "Point" as const, coordinates: [1, 2] },
    });
    const layer = geojsonLayer({
      geojson: { type: "FeatureCollection", features: [point("a", "X"), point("b", "Y")] },
      style: {
        ...DEFAULT_LAYER_STYLE,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "name",
          dedupe: "concatenate",
          transform: "lowercase",
          sizeExpression: '["get", "size"]',
        },
      },
    });
    const [points, labels] = parts(layer);
    assert.equal(points.labelingInfo, undefined);
    assert.equal(labels.interactive, false);
    assert.deepEqual(
      labels.features!.features.map((f) => f.properties?.[ARCGIS_LABEL_FIELD]),
      ["x\ny"],
    );
    assert.equal(labels.labelingInfo?.length, 1);
  });

  it("bins a continuous label colour ramp instead of a class per feature", () => {
    const features = Array.from({ length: 200 }, (_, i) => ({
      type: "Feature" as const,
      id: `f${i}`,
      properties: { name: `f${i}`, v: i },
      geometry: { type: "Point" as const, coordinates: [i / 10, 0] },
    }));
    const layer = geojsonLayer({
      geojson: { type: "FeatureCollection", features },
      style: {
        ...DEFAULT_LAYER_STYLE,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "name",
          colorExpression:
            '["interpolate", ["linear"], ["get", "v"], 0, "#000000", 199, "#ffffff"]',
        },
      },
    });
    const classes = parts(layer)[0].labelingInfo ?? [];
    assert.ok(classes.length > 1 && classes.length <= 16, String(classes.length));
    // An alpha ramp is binned too.
    const faded = parts({
      ...layer,
      style: {
        ...layer.style,
        labels: {
          ...layer.style.labels,
          colorExpression:
            '["interpolate", ["linear"], ["get", "v"], 0, "rgba(0,0,0,0)", 199, "#000000"]',
        },
      },
    })[0].labelingInfo;
    assert.ok(faded && faded.length > 1 && faded.length <= 64, String(faded?.length));
  });

  it("groups data-defined label overrides into label classes", () => {
    const point = (id: string, rank: number, big: boolean) => ({
      type: "Feature" as const,
      id,
      properties: { name: id, rank, big },
      geometry: { type: "Point" as const, coordinates: [rank, 0] },
    });
    const layer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [point("a", 3, true), point("b", 1, false), point("c", 2, true)],
      },
      opacity: 0.5,
      style: {
        ...DEFAULT_LAYER_STYLE,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "name",
          sizeExpression: '["case", ["get", "big"], 20, 10]',
          colorExpression: '["case", ["get", "big"], "#ff0000", "#0000ff"]',
          opacityExpression: '["+", 0, 0.25]',
          visibilityExpression: '["!=", ["get", "name"], "c"]',
          priorityExpression: '["get", "rank"]',
        },
      },
    });
    const [part] = parts(layer);
    const features = part.features!.features;
    // The hidden label is blanked.
    assert.deepEqual(
      features.map((f) => [f.properties?.[ARCGIS_ID_FIELD], f.properties?.[ARCGIS_LABEL_FIELD]]),
      [
        ["a", "a"],
        ["b", "b"],
        ["c", ""],
      ],
    );
    // One class per resolved size and colour.
    const classes = part.labelingInfo ?? [];
    const classOf = (index: number) => `gl__lcls = '${features[index].properties?.gl__lcls}'`;
    assert.deepEqual(
      classes.map((c) => c.where),
      [classOf(0), classOf(1)],
    );
    assert.equal(classOf(0), classOf(2));
    const big = classes[0].symbol as unknown as { color: number[]; font: { size: string } };
    assert.equal(big.font.size, "20px");
    assert.equal((classes[1].symbol as unknown as { font: { size: string } }).font.size, "10px");
    // The SDK has no label priority: the Style panel names the expression.
    assert.deepEqual(arcgisUnsupportedStyleSettings(layer, false), ["labelPriority"]);
    // The 0.25 override replaces the layer's 0.5 opacity.
    assert.deepEqual(big.color, [255, 0, 0, 0.5]);
  });
});

describe("ArcGIS service records", () => {
  it("loads a MapServer sublayer as a feature layer, not a map image", () => {
    const record = (url: string) =>
      compileArcgisLayer(
        geojsonLayer({ geojson: undefined, type: "arcgis", source: { type: "geojson", url } }),
      );
    assert.equal(record("https://h/rest/services/USA/MapServer/2").kind, "feature-service");
    assert.equal(record("https://h/rest/services/USA/MapServer").kind, "map-image");
    assert.equal(record("https://h/rest/services/USA/FeatureServer/0").kind, "feature-service");
  });
});

describe("ArcGIS text markers", () => {
  it("draws Geo Editor text markers as their own text, one class per colour", () => {
    const layer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "t1",
            properties: { __gm_shape: "text_marker", __gm_text: "Hello" },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            id: "t2",
            properties: { shape: "text_marker", text: "Note", "text-color": "#ff0000" },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
          {
            type: "Feature",
            id: "dot",
            properties: {},
            geometry: { type: "Point", coordinates: [2, 2] },
          },
        ],
      },
    });
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    // The ordinary point part keeps only the plain point.
    const [points, text] = plan.parts;
    assert.deepEqual(
      points.features?.features.map((f) => f.properties?.[ARCGIS_ID_FIELD]),
      ["dot"],
    );
    assert.deepEqual(
      text.features?.features.map((f) => f.properties?.[ARCGIS_LABEL_FIELD]),
      ["Hello", "Note"],
    );
    assert.equal(text.labelingInfo?.length, 2);
    assert.deepEqual(
      text.labelingInfo?.map((info) => info.where),
      [`${ARCGIS_SYMBOL_FIELD} = 't0'`, `${ARCGIS_SYMBOL_FIELD} = 't1'`],
    );
    assert.deepEqual(
      (text.labelingInfo?.[1].symbol as unknown as { color: number[] }).color.slice(0, 3),
      [255, 0, 0],
    );
  });
});

describe("ArcGIS annotation layers", () => {
  it("leaves hidden annotations out, as MapLibre's layer sync does", () => {
    const layer = geojsonLayer({
      metadata: { sourceKind: "annotation" },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "shown",
            properties: { visible: true },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            id: "hidden",
            properties: { visible: false },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
    });
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    const ids = plan.parts.flatMap(
      (part) => part.features?.features.map((f) => f.properties?.[ARCGIS_ID_FIELD]) ?? [],
    );
    assert.deepEqual(ids, ["shown"]);
  });
});

describe("ArcGIS raster, service and media compilation", () => {
  it("compiles XYZ tiles into a WebTileLayer plan with copyright and bounds", () => {
    const layer: GeoLibreLayer = {
      ...geojsonLayer({ geojson: undefined }),
      type: "xyz",
      source: {
        type: "raster",
        tiles: ["https://tiles.example/{z}/{x}/{y}.png"],
        attribution: "© Tiles",
        bounds: [-10, -5, 10, 5],
      },
      style: { ...DEFAULT_LAYER_STYLE, minZoom: 3, maxZoom: 18 },
      opacity: 0.5,
    };
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "web-tile");
    if (plan.kind !== "web-tile") return;
    assert.equal(plan.urlTemplate, "https://tiles.example/{level}/{col}/{row}.png");
    assert.equal(plan.copyright, "© Tiles");
    assert.deepEqual(plan.bounds, [-10, -5, 10, 5]);
    assert.equal(plan.opacity, 0.5);
    assert.ok(plan.minScale > 0 && plan.maxScale > 0);
  });
  it("compiles a WMS record into a WMSLayer plan outside the dev server", () => {
    const layer: GeoLibreLayer = {
      ...geojsonLayer({ geojson: undefined }),
      type: "wms",
      source: {
        type: "raster",
        tiles: [
          "https://wms.example/ows?SERVICE=WMS&REQUEST=GetMap&LAYERS=roads&FORMAT=image/png&BBOX={bbox-epsg-3857}",
        ],
      },
    };
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "wms");
    if (plan.kind === "wms") assert.deepEqual(plan.sublayers, [{ name: "roads" }]);
  });
  it("turns vector tiles into a Mapbox style document with labels in an Esri font", () => {
    const layer: GeoLibreLayer = {
      ...geojsonLayer({ geojson: undefined }),
      type: "vector-tiles",
      source: {
        type: "vector",
        tiles: ["https://tiles.example/{z}/{x}/{y}.pbf"],
        sourceLayers: ["water"],
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" },
      },
    };
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "vector-tile");
    if (plan.kind !== "vector-tile") return;
    const style = plan.style as {
      version: number;
      sources: object;
      layers: { type: string; layout?: Record<string, unknown> }[];
    };
    assert.equal(style.version, 8);
    assert.equal(Object.keys(style.sources).length, 1);
    assert.ok(style.layers.length >= 3);
    // The label layer is kept, in a font Esri's glyph service has; the engine
    // adds the glyphs and sprite (`arcgis-sprite.ts`).
    const label = style.layers.find((l) => l.type === "symbol");
    assert.deepEqual(label?.layout?.["text-font"], ["Arial Regular"]);
    // Opacity and visibility are native layer properties, so the style must
    // not change with them — otherwise every slider tick rebuilds the layer.
    const faded = compileArcgisLayer({ ...layer, opacity: 0.3, visible: false });
    if (faded.kind !== "vector-tile") return;
    assert.deepEqual(faded.style, plan.style);
    assert.equal(faded.opacity, 0.3);
    assert.equal(faded.visible, false);
  });
  it("names the SDK's service class for an ArcGIS service record", () => {
    const base = geojsonLayer({ geojson: undefined });
    const feature: GeoLibreLayer = {
      ...base,
      type: "arcgis",
      source: { type: "geojson", url: "https://host/arcgis/rest/services/X/FeatureServer/0" },
    };
    assert.equal(compileArcgisLayer(feature).kind, "feature-service");
    // Filters reach the service as SQL; one with no SQL form is reported.
    const filtered = compileArcgisLayer({
      ...feature,
      quickFilters: [
        { id: "a", field: "STATE", kind: "categorical", values: ["TN", "GA"] },
        { id: "b", field: "POP", kind: "range", min: 1000, max: null },
      ],
    } as GeoLibreLayer);
    if (filtered.kind !== "feature-service") throw new Error("expected feature-service");
    // The range quick filter's blank guard reaches SQL as IS NOT NULL, never as
    // a comparison with '' that a numeric column would reject.
    assert.equal(
      filtered.definitionExpression,
      "(STATE IN ('TN', 'GA')) AND ((POP IS NOT NULL) AND (POP >= 1000))",
    );
    assert.equal(filtered.filterUnsupported, undefined);
    const odd = compileArcgisLayer({
      ...feature,
      embedFilter: ["==", ["geometry-type"], "Point"],
    });
    if (odd.kind !== "feature-service") throw new Error("expected feature-service");
    assert.equal(odd.definitionExpression, undefined);
    assert.equal(odd.filterUnsupported, true);
    const image: GeoLibreLayer = {
      ...base,
      type: "arcgis",
      source: { type: "raster", url: "https://host/arcgis/rest/services/X/ImageServer" },
    };
    assert.equal(compileArcgisLayer(image).kind, "imagery");
    // A saved rendered image cache must remain tiled on this renderer too.
    const cachedImage = compileArcgisLayer({
      ...base,
      type: "raster",
      source: {
        type: "raster",
        tiles: ["https://host/arcgis/rest/services/X/ImageServer/tile/{z}/{y}/{x}"],
        tileSize: 256,
      },
      sourcePath: "https://host/arcgis/rest/services/X/ImageServer",
      metadata: {
        sourceKind: "arcgis-image-service",
        arcgisLayerType: "image-service",
        arcgisSourceType: "url",
        arcgisTiled: true,
        hasAccessToken: false,
      },
    });
    assert.equal(cachedImage.kind, "web-tile");
    if (cachedImage.kind !== "web-tile") throw new Error("Expected a rendered cache template");
    assert.equal(
      cachedImage.urlTemplate,
      "https://host/arcgis/rest/services/X/ImageServer/tile/{level}/{row}/{col}",
    );
    // A hosted tiled imagery layer caches raw LERC values: flagged, or
    // recognized by its ArcGIS Online host when the flag is absent.
    assert.equal(
      compileArcgisLayer({ ...image, metadata: { arcgisRawTiles: true } }).kind,
      "imagery-tile",
    );
    const hosted: GeoLibreLayer = {
      ...base,
      type: "arcgis",
      source: {
        type: "raster",
        url: "https://tiledimageservices.arcgis.com/Org/arcgis/rest/services/W/ImageServer",
      },
    };
    assert.equal(compileArcgisLayer(hosted).kind, "imagery-tile");
    assert.equal(
      compileArcgisLayer({ ...hosted, metadata: { arcgisRawTiles: false } }).kind,
      "imagery",
    );
    // The ArcGIS Layer panel's raster record of such a service draws from the
    // service, not from its LERC tile template.
    const panel = compileArcgisLayer({
      ...base,
      type: "raster",
      source: {
        type: "raster",
        tiles: ["https://host/arcgis/rest/services/X/ImageServer/tile/{z}/{y}/{x}"],
      },
      sourcePath: "https://host/arcgis/rest/services/X/ImageServer",
      metadata: { sourceKind: "arcgis-image-service", arcgisRawTiles: true },
    });
    assert.deepEqual(
      { kind: panel.kind, url: (panel as { url?: string }).url },
      { kind: "imagery-tile", url: "https://host/arcgis/rest/services/X/ImageServer" },
    );
    // A token the panel put in the tile template travels with the plan.
    const secured = compileArcgisLayer({
      ...base,
      type: "raster",
      source: {
        type: "raster",
        tiles: ["https://host/arcgis/rest/services/X/ImageServer/tile/{z}/{y}/{x}?token=abc"],
      },
      sourcePath: "https://host/arcgis/rest/services/X/ImageServer",
      metadata: { sourceKind: "arcgis-image-service", arcgisRawTiles: true },
    });
    assert.equal((secured as { token?: string }).token, "abc");
    const plus = compileArcgisLayer({
      ...base,
      type: "raster",
      source: {
        type: "raster",
        tiles: ["https://host/arcgis/rest/services/X/ImageServer/tile/{z}/{y}/{x}?token=a+b%2Fc"],
      },
      sourcePath: "https://host/arcgis/rest/services/X/ImageServer",
      metadata: { sourceKind: "arcgis-image-service", arcgisRawTiles: true },
    });
    assert.equal((plus as { token?: string }).token, "a+b/c");
    // A rendering rule needs `/exportImage`, so the record keeps that path.
    assert.equal(
      compileArcgisLayer({ ...hosted, metadata: { arcgisRenderingRule: "{}" } }).kind,
      "imagery",
    );
    const tiled: GeoLibreLayer = {
      ...base,
      type: "arcgis",
      source: { type: "raster", url: "https://host/arcgis/rest/services/X/MapServer" },
      metadata: { arcgisTiled: true },
    };
    assert.equal(compileArcgisLayer(tiled).kind, "tile-service");
    const dynamic: GeoLibreLayer = { ...tiled, metadata: {} };
    assert.equal(compileArcgisLayer(dynamic).kind, "map-image");
  });
  it("georeferences an image overlay by the extent of its corners", () => {
    const layer: GeoLibreLayer = {
      ...geojsonLayer({ geojson: undefined }),
      type: "image",
      source: {
        type: "image",
        url: "https://example.com/a.png",
        coordinates: [
          [0, 2],
          [3, 2],
          [3, 0],
          [0, 0],
        ],
      },
    };
    const plan = compileArcgisLayer(layer);
    assert.equal(plan.kind, "media-image");
    if (plan.kind === "media-image") {
      assert.deepEqual(plan.extent, [0, 0, 3, 2]);
      assert.deepEqual(plan.corners, [
        [0, 2],
        [3, 2],
        [3, 0],
        [0, 0],
      ]);
    }
  });
  it("rejects MLT archives, custom protocols and plugin-owned mirrors", () => {
    const base = geojsonLayer({ geojson: undefined });
    assert.throws(
      () =>
        compileArcgisLayer({
          ...base,
          type: "pmtiles",
          source: { url: "https://x/a.pmtiles", encoding: "mlt" },
        }),
      /MVT/,
    );
    assert.throws(
      () =>
        compileArcgisLayer({
          ...base,
          type: "xyz",
          source: { type: "raster", tiles: ["cog://https://x/a.tif/{z}/{x}/{y}"] },
        }),
      /not supported/,
    );
    const mirror: GeoLibreLayer = {
      ...base,
      type: "raster",
      source: { sourceId: "x" },
      metadata: { externalNativeLayer: true, nativeLayerIds: ["a"] },
    };
    assert.equal(isArcgisPluginLayer(mirror), true);
    assert.equal(isArcgisSupportedLayer(mirror), false);
    assert.equal(isArcgisSupportedLayer({ ...base, type: "mbtiles", source: {} }), false);
  });
});

describe("ArcGIS SQL filter translation", () => {
  it("translates comparisons, sets, null checks and boolean combinators", () => {
    assert.equal(filterToSql(["==", ["get", "a"], 1]), "a = 1");
    assert.equal(filterToSql(["!=", ["get", "a"], "x'y"]), "a <> 'x''y'");
    assert.equal(filterToSql([">=", ["to-number", ["get", "n"]], 5]), "n >= 5");
    assert.equal(filterToSql(["==", ["get", "a"], null]), "a IS NULL");
    assert.equal(filterToSql(["has", "a"]), "a IS NOT NULL");
    assert.equal(filterToSql(["in", ["get", "a"], ["literal", ["x", 2]]]), "a IN ('x', 2)");
    assert.equal(
      filterToSql(["any", ["==", ["get", "a"], 1], ["!", ["has", "b"]]]),
      "(a = 1) OR (NOT (b IS NOT NULL))",
    );
  });
  it("translates the quick text filter's three operators", () => {
    const hay = ["downcase", ["to-string", ["get", "name"]]];
    assert.equal(filterToSql(["==", hay, "ab"]), "UPPER(name) = 'AB'");
    assert.equal(
      filterToSql(["==", ["index-of", "a_b", hay], 0]),
      "UPPER(name) LIKE 'A\\_B%' ESCAPE '\\'",
    );
    assert.equal(
      filterToSql(["!=", ["index-of", "50%", hay], -1]),
      "UPPER(name) LIKE '%50\\%%' ESCAPE '\\'",
    );
  });
  it("refuses what SQL cannot express", () => {
    assert.equal(filterToSql(["==", ["geometry-type"], "Point"]), null);
    assert.equal(filterToSql(["<", ["get", "bad name"], 1]), null);
    assert.equal(filterToSql(["all", ["==", ["get", "a"], 1], ["within", {}]]), null);
    assert.equal(
      filterToSql(["==", ["slice", ["to-string", ["get", "d"]], 0, 10], "2024-01-01"]),
      null,
    );
  });
});

describe("ArcGIS basemap planning", () => {
  it("uses an Esri style only with an API key, else keyless World Imagery", () => {
    assert.deepEqual(planArcgisBasemap(undefined, "arcgis/streets", true), {
      kind: "esri-style",
      id: "arcgis/streets",
    });
    // Without a key the pinned style (the new-project default) draws Esri
    // World Imagery, not a translation of the shared basemap.
    const imagery = {
      kind: "tile-service",
      url: "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer",
    };
    assert.deepEqual(planArcgisBasemap(undefined, "arcgis/streets", false), imagery);
    assert.deepEqual(
      planArcgisBasemap(
        "https://tiles.openfreemap.org/styles/liberty",
        "arcgis/topographic",
        false,
      ),
      imagery,
    );
    // A malformed override never reaches the SDK.
    assert.notEqual(planArcgisBasemap(undefined, "https://evil/{z}", true).kind, "esri-style");
  });
  it("translates an explicitly chosen shared basemap, with World Imagery as the fallback", () => {
    assert.deepEqual(planArcgisBasemap(BLANK_BASEMAP, undefined, false), { kind: "none" });
    const plan = planArcgisBasemap(
      "https://tiles.openfreemap.org/styles/liberty",
      undefined,
      false,
    );
    assert.equal(plan.kind, "web-tile");
    if (plan.kind === "web-tile") {
      assert.ok(plan.urlTemplate.includes("{level}/{col}/{row}"));
      assert.ok(!/<[^>]+>/.test(plan.copyright));
    }
    // A style with no raster form falls back to imagery, not OpenStreetMap.
    assert.deepEqual(planArcgisBasemap("https://example.com/style.json", undefined, false), {
      kind: "tile-service",
      url: "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer",
    });
  });
});

describe("compileArcgisLayer extrusion", () => {
  const buildings = geojsonLayer({
    style: {
      ...DEFAULT_LAYER_STYLE,
      extrusionEnabled: true,
      extrusionColor: "#ff0000",
      extrusionOpacity: 0.5,
      extrusionHeightProperty: "levels",
      extrusionHeightScale: 3,
      extrusionBase: 2,
    },
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "a",
          properties: { levels: 4, height: 99 },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        },
        {
          type: "Feature",
          id: "b",
          properties: { levels: "-1" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [2, 2],
                [3, 2],
                [3, 3],
                [2, 2],
              ],
            ],
          },
        },
      ],
    },
  });

  it("extrudes polygons by a size visual variable in a scene", () => {
    const plan = compileArcgisLayer(buildings, { scene: true });
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    const [part] = plan.parts;
    assert.equal(part.renderer.type, "simple");
    if (part.renderer.type !== "simple") return;
    assert.deepEqual(part.renderer.symbol, {
      type: "polygon-3d",
      symbolLayers: [{ type: "extrude", material: { color: [255, 0, 0, 0.5] } }],
    });
    assert.deepEqual(part.renderer.visualVariables, [
      { type: "size", field: ARCGIS_HEIGHT_FIELD, valueUnit: "meters" },
    ]);
    // As on MapLibre the height (property times scale) is the top and the base
    // the bottom, so the SDK extrudes by the difference; a top below the base
    // is flat.
    assert.deepEqual(
      part.features?.features.map((f) => f.properties?.[ARCGIS_HEIGHT_FIELD]),
      [10, 0],
    );
    assert.deepEqual(part.elevationInfo, { mode: "relative-to-ground", offset: 2 });
  });

  it("writes a data-driven base per feature and reads it by elevation expression", () => {
    const plan = compileArcgisLayer(
      {
        ...buildings,
        style: {
          ...buildings.style,
          // Floors stacked from `levels`: base = 1 + levels * 2, roof = base + 3.
          extrusionBase: 1,
          extrusionBaseProperty: "levels",
          extrusionBaseScale: 2,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: '["+", ["*", ["to-number", ["get", "levels"], 0], 2], 4]',
        },
      },
      { scene: true },
    );
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    const [part] = plan.parts;
    // Feature a: base 1 + 4 * 2 = 9, roof 4 * 2 + 4 = 12, so 3 m tall. Feature
    // b's base (1 - 2 = -1) is clamped to the ground as MapLibre clamps it.
    assert.deepEqual(
      part.features?.features.map((f) => f.properties?.[ARCGIS_BASE_FIELD]),
      [9, 0],
    );
    assert.deepEqual(
      part.features?.features.map((f) => f.properties?.[ARCGIS_HEIGHT_FIELD]),
      [3, 2],
    );
    assert.deepEqual(part.elevationInfo, {
      mode: "relative-to-ground",
      featureExpressionInfo: { expression: `$feature.${ARCGIS_BASE_FIELD}` },
      unit: "meters",
    });
  });

  it("clamps a negative flat base to the ground, as MapLibre does", () => {
    const plan = compileArcgisLayer(
      { ...buildings, style: { ...buildings.style, extrusionBase: -2, extrusionFloorHeight: 3 } },
      { scene: true },
    );
    if (plan.kind !== "geojson") return assert.fail("expected a geojson plan");
    const [part] = plan.parts;
    assert.deepEqual(part.elevationInfo, { mode: "relative-to-ground", offset: 0 });
    // Roof max(0, -2) + 3 = 3 above a floor on the ground: 3 m, not 5 m.
    assert.deepEqual(
      part.features?.features.map((f) => f.properties?.[ARCGIS_HEIGHT_FIELD]),
      [3, 3],
    );
  });

  it("keeps a flat base out of the per-feature attributes", () => {
    const plan = compileArcgisLayer(buildings, { scene: true });
    if (plan.kind !== "geojson") return assert.fail("expected a geojson plan");
    assert.ok(
      plan.parts[0].features?.features.every((f) => !(ARCGIS_BASE_FIELD in (f.properties ?? {}))),
    );
  });

  it("colours and sizes by the advanced expressions", () => {
    const plan = compileArcgisLayer(
      {
        ...buildings,
        style: {
          ...buildings.style,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: '["*", ["to-number", ["get", "levels"]], 10]',
          extrusionColorExpression:
            '["case", [">", ["to-number", ["get", "levels"]], 0], "#00ff00", "#0000ff"]',
        },
      },
      { scene: true },
    );
    if (plan.kind !== "geojson") return assert.fail("expected a GeoJSON plan");
    const [part] = plan.parts;
    assert.equal(part.renderer.type, "unique-value");
    assert.deepEqual(
      part.features?.features.map((f) => f.properties?.[ARCGIS_HEIGHT_FIELD]),
      [38, 0],
    );
    if (part.renderer.type !== "unique-value") return;
    assert.deepEqual(
      part.renderer.uniqueValueInfos.map(
        (info) =>
          (info.symbol.symbolLayers as { material: { color: number[] } }[])[0].material.color,
      ),
      [
        [0, 255, 0, 0.5],
        [0, 0, 255, 0.5],
      ],
    );
  });

  it("keeps categorized colours on extrusions, as MapLibre's fill-extrusion does", () => {
    const plan = compileArcgisLayer(
      {
        ...buildings,
        geojson: {
          ...buildings.geojson!,
          features: buildings.geojson!.features.map((f, i) => ({
            ...f,
            properties: { ...f.properties, kind: i ? "shop" : "home" },
          })),
        },
        style: {
          ...buildings.style,
          vectorStyleMode: "categorized",
          vectorStyleProperty: "kind",
          vectorStyleStops: [
            { value: "home", color: "#00ff00" },
            { value: "shop", color: "#0000ff" },
          ],
        },
      },
      { scene: true },
    );
    if (plan.kind !== "geojson") return assert.fail("expected a GeoJSON plan");
    const [part] = plan.parts;
    if (part.renderer.type !== "unique-value")
      return assert.fail("expected a unique-value renderer");
    assert.deepEqual(
      part.renderer.uniqueValueInfos.map(
        (info) =>
          (info.symbol.symbolLayers as { material: { color: number[] } }[])[0].material.color,
      ),
      [
        [0, 255, 0, 0.5],
        [0, 0, 255, 0.5],
      ],
    );
  });

  it("extrudes flat without a height property and reports zoom-dependent expressions", () => {
    const flat = compileArcgisLayer(
      {
        ...buildings,
        style: { ...buildings.style, extrusionHeightProperty: "" },
      },
      { scene: true },
    );
    if (flat.kind !== "geojson") return assert.fail("expected a GeoJSON plan");
    // A `height` field in the data is not read when no property is chosen.
    assert.deepEqual(
      flat.parts[0].features?.features.map((f) => f.properties?.[ARCGIS_HEIGHT_FIELD]),
      [0, 0],
    );
    assert.equal(flat.zoomDependent, false);
    const zoomed = compileArcgisLayer(
      {
        ...buildings,
        style: {
          ...buildings.style,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: '["*", ["zoom"], 10]',
        },
      },
      { scene: true, zoom: 5 },
    );
    if (zoomed.kind !== "geojson") return assert.fail("expected a GeoJSON plan");
    assert.equal(zoomed.zoomDependent, true);
    assert.equal(zoomed.parts[0].features?.features[0].properties?.[ARCGIS_HEIGHT_FIELD], 48);
  });

  it("keeps flat fills on a 2D map", () => {
    const plan = compileArcgisLayer(buildings);
    if (plan.kind !== "geojson") return assert.fail("expected a GeoJSON plan");
    const [part] = plan.parts;
    assert.equal(part.elevationInfo, undefined);
    assert.equal(part.renderer.visualVariables, undefined);
    if (part.renderer.type !== "simple") return assert.fail("expected a simple renderer");
    assert.equal(part.renderer.symbol.type, "simple-fill");
    assert.equal(part.features?.features[0].properties?.[ARCGIS_HEIGHT_FIELD], undefined);
  });
});

describe("ArcGIS native point styles and altitude", () => {
  const points = geojsonLayer({
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "a",
          properties: { weight: "3" },
          geometry: { type: "Point", coordinates: [10, 20, 100] },
        },
        {
          type: "Feature",
          id: "b",
          properties: { weight: -2 },
          geometry: { type: "Point", coordinates: [11, 21, 200] },
        },
      ],
    },
  });
  it("bakes weighted heatmaps with the shared ramp, including zero intensity", () => {
    const layer = {
      ...points,
      style: {
        ...points.style,
        pointRenderer: "heatmap" as const,
        heatmapWeightProperty: "weight",
        heatmapIntensity: 2,
      },
    };
    const plan = compileArcgisLayer(layer, { scene: true });
    assert.equal(plan.kind, "geojson");
    if (plan.kind !== "geojson") return;
    const part = plan.parts[0];
    assert.equal(part.renderer.type, "heatmap");
    assert.deepEqual(
      // Weights are scaled by the field maximum (3) before intensity, as on the
      // MapLibre heatmap (#3471): 3 / 3 * 2 = 2, and negatives clamp to 0.
      part.features?.features.map((f) => f.properties?.gl__weight),
      [2, 0],
    );
    assert.equal(part.markerStyle, undefined);
    if (part.renderer.type !== "heatmap") return;
    assert.equal(part.renderer.colorStops[0].color[3], 0);
    assert.equal(part.renderer.colorStops.at(-1)?.ratio, 1);
    const zero = compileArcgisLayer({ ...layer, style: { ...layer.style, heatmapIntensity: 0 } });
    if (zero.kind === "geojson")
      assert.ok(zero.parts[0].features?.features.every((f) => f.properties?.gl__weight === 0));
  });
  it("skips point symbol evaluation for heatmaps while preserving mixed geometry styles", () => {
    let symbolReads = 0;
    const plan = compileArcgisLayer({
      ...mixed,
      geojson: {
        type: "FeatureCollection",
        features: mixed.geojson!.features.map((feature) => ({
          ...feature,
          properties: {
            ...feature.properties,
            weight: 3,
            get size() {
              if (feature.geometry?.type === "Point") symbolReads++;
              return 50;
            },
          },
        })),
      },
      style: {
        ...mixed.style,
        pointRenderer: "heatmap",
        heatmapWeightProperty: "weight",
        proportionalSizeEnabled: true,
        proportionalSizeProperty: "size",
      },
    });
    if (plan.kind !== "geojson") return assert.fail("expected GeoJSON");
    assert.equal(symbolReads, 0);
    assert.deepEqual(
      plan.parts.map((part) => part.renderer.type),
      ["simple", "simple", "heatmap"],
    );
    // Every point weighs the field maximum, so each normalizes to 1.
    assert.equal(plan.parts[2].features?.features[0].properties?.gl__weight, 1);
  });
  it("clusters in 2D and restores individual symbols in scenes", () => {
    const layer = {
      ...points,
      style: {
        ...points.style,
        pointRenderer: "cluster" as const,
        clusterRadius: 72,
        clusterMaxZoom: 9,
      },
    };
    const flat = compileArcgisLayer(layer);
    const scene = compileArcgisLayer(layer, { scene: true });
    if (flat.kind !== "geojson" || scene.kind !== "geojson") throw new Error("Expected GeoJSON");
    assert.equal(flat.parts[0].featureReduction?.clusterRadius, "72px");
    assert.equal(flat.parts[0].featureReduction?.maxScale, zoomToScale(10));
    assert.equal(scene.parts[0].featureReduction, undefined);
  });
  it("applies absolute feature Z, scale and offset without changing source coordinates", () => {
    const layer = {
      ...points,
      style: {
        ...points.style,
        elevation3dEnabled: true,
        elevation3dVerticalScale: 2,
        elevation3dOffset: 30,
      },
    };
    const scene = compileArcgisLayer(layer, { scene: true });
    const flat = compileArcgisLayer(layer);
    if (scene.kind !== "geojson" || flat.kind !== "geojson") throw new Error("Expected GeoJSON");
    assert.equal(scene.parts[0].hasZ, true);
    assert.deepEqual(scene.parts[0].elevationInfo, { mode: "absolute-height", offset: 0 });
    assert.deepEqual(scene.parts[0].features?.features[0].geometry, {
      type: "Point",
      coordinates: [10, 20, 230],
    });
    assert.deepEqual(points.geojson?.features[0].geometry, {
      type: "Point",
      coordinates: [10, 20, 100],
    });
    assert.equal(flat.parts[0].hasZ, undefined);
  });
  it("only bakes fill patterns for flat polygon parts", () => {
    const layer = { ...mixed, style: { ...mixed.style, fillPattern: "hatch" as const } };
    const flat = compileArcgisLayer(layer);
    const scene = compileArcgisLayer(layer, { scene: true });
    if (flat.kind !== "geojson" || scene.kind !== "geojson") throw new Error("Expected GeoJSON");
    assert.equal(flat.parts[0].patternStyle?.fillPattern, "hatch");
    assert.ok(flat.parts.slice(1).every((part) => !part.patternStyle));
    assert.ok(scene.parts.every((part) => !part.patternStyle));
  });
  it("applies an altitude offset to zero-Z coordinates", () => {
    const plan = compileArcgisLayer(
      {
        ...points,
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
              geometry: { type: "Point", coordinates: [10, 20, 0] },
            },
          ],
        },
        style: { ...points.style, elevation3dEnabled: true, elevation3dOffset: 30 },
      },
      { scene: true },
    );
    if (plan.kind !== "geojson") return assert.fail("expected GeoJSON");
    assert.equal(plan.parts[0].hasZ, true);
    assert.deepEqual(plan.parts[0].elevationInfo, { mode: "absolute-height", offset: 0 });
    assert.deepEqual(plan.parts[0].features?.features[0].geometry, {
      type: "Point",
      coordinates: [10, 20, 30],
    });
  });
});

it("leaves deck visualizations to the overlay and badges views without a host", () => {
  const layer = geojsonLayer({ type: "deckgl-viz", metadata: { sourceKind: "deckgl-viz" } });
  assert.equal(compileArcgisLayer(layer, { scene: true, deckOverlay: true }).kind, "external-deck");
  assert.throws(() => compileArcgisLayer(layer, { deckOverlay: false }), /local scene/);
  assert.equal(isArcgisSupportedLayer(layer, true), true);
  assert.equal(isArcgisSupportedLayer(layer, false), false);
});

it("accepts adapted plugin layers only when an ArcGIS deck overlay is available", () => {
  for (const [type, sourceKind] of [
    ["lidar", "lidar-url"],
    ["duckdb-query", "duckdb-query"],
    ["3d-tiles", "3d-tiles-url"],
  ] as const) {
    const layer = geojsonLayer({ type, metadata: { sourceKind } });
    assert.equal(compileArcgisLayer(layer, { deckOverlay: true }).kind, "external-deck");
    assert.equal(isArcgisSupportedLayer(layer, false), false);
    assert.throws(() => compileArcgisLayer(layer, { deckOverlay: false }), /flat ArcGIS/);
  }
});
