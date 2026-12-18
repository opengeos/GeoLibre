import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, FeatureCollection } from "geojson";
import {
  GEO_EDITOR_PLUGIN_ID,
  geoEditorShortcutsToRestore,
  geomanCommittedLayerPaint,
  geomanDisplayLayerPaint,
  getGeoEditorOptions,
  hasMassingFeatures,
  installGeomanActionPatches,
  isGeomanCommittedDisplayLayer,
  maplibreGeoEditorPlugin as plugin,
  setGeoEditorFileTools,
  sketchesStyleForMassing,
  withCreatedSketch,
  withoutSupersededSketchCopies,
} from "../packages/plugins/src/plugins/maplibre-geo-editor";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "../packages/core/src";
import { circlePaint, fillPaint, linePaint } from "../packages/map/src/style-mapper";
import { NULL_GEOMETRY } from "./helpers/null-geometry";

const polygon = (properties: Record<string, unknown>) => ({
  type: "Feature" as const,
  properties,
  geometry: {
    type: "Polygon" as const,
    coordinates: [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    ],
  },
});

const sketchesLayer = (): GeoLibreLayer => ({
  id: "sketches",
  name: "Sketches",
  type: "geojson",
  visible: true,
  opacity: 1,
  source: {},
  style: structuredClone(DEFAULT_LAYER_STYLE),
  metadata: {},
  geojson: { type: "FeatureCollection", features: [] },
});

describe("maplibreGeoEditorPlugin", () => {
  // The Layers panel toggle keys its active-state highlight on the exported
  // constant, so the two must never drift apart.
  it("has the exported id", () => {
    assert.equal(plugin.id, GEO_EDITOR_PLUGIN_ID);
  });

  it("only identifies polygons with a finite numeric height as massing", () => {
    assert.equal(hasMassingFeatures({ type: "FeatureCollection", features: [polygon({})] }), false);
    assert.equal(
      hasMassingFeatures({
        type: "FeatureCollection",
        features: [{ type: "Feature", properties: { height: 10 }, geometry: NULL_GEOMETRY }],
      }),
      false,
    );
    assert.equal(
      hasMassingFeatures({ type: "FeatureCollection", features: [polygon({ height: 10 })] }),
      true,
    );
    assert.equal(
      hasMassingFeatures({ type: "FeatureCollection", features: [polygon({ height: "10" })] }),
      true,
    );
    assert.equal(
      hasMassingFeatures({ type: "FeatureCollection", features: [polygon({ height: "ten" })] }),
      false,
    );
  });

  it("enables and then resets only the auto-managed massing style", () => {
    const layer = sketchesLayer();
    const massing = { type: "FeatureCollection" as const, features: [polygon({ height: 10 })] };
    const flat = { type: "FeatureCollection" as const, features: [polygon({})] };

    layer.style = sketchesStyleForMassing(layer, massing);
    assert.equal(layer.style.extrusionEnabled, true);
    assert.equal(layer.style.elevation3dEnabled, false);

    layer.style = sketchesStyleForMassing(layer, flat);
    assert.equal(layer.style.extrusionEnabled, false);
    assert.equal(layer.style.extrusionHeightExpression, "");

    layer.style = { ...layer.style, extrusionEnabled: true, extrusionHeightExpression: "custom" };
    assert.equal(sketchesStyleForMassing(layer, flat), layer.style);
  });

  it("keeps the auto-managed style off once the user switches the layer to 2D", () => {
    const layer = sketchesLayer();
    layer.id = "switched-to-2d";
    const massing = { type: "FeatureCollection" as const, features: [polygon({ height: 10 })] };

    layer.style = sketchesStyleForMassing(layer, massing);
    assert.equal(layer.style.extrusionEnabled, true);

    // The Style panel's 2D radio clears the flags but leaves the expression.
    layer.style = { ...layer.style, extrusionEnabled: false, elevation3dEnabled: false };
    assert.equal(sketchesStyleForMassing(layer, massing), layer.style);
  });

  it("only defers to a custom height expression that is actually rendering", () => {
    const massing = { type: "FeatureCollection" as const, features: [polygon({ height: 10 })] };

    // Advanced mode off: the expression is inert (`extrusionHeightValue` ignores
    // it), so massing may take the layer over.
    const stray = sketchesLayer();
    stray.id = "stray-expression";
    stray.style = {
      ...stray.style,
      extrusionEnabled: true,
      extrusionAdvancedStyleEnabled: false,
      extrusionHeightExpression: "custom",
    };
    assert.equal(
      sketchesStyleForMassing(stray, massing).extrusionHeightExpression !== "custom",
      true,
    );

    // Advanced mode on: the user's expression is driving the render, so it stands.
    const live = sketchesLayer();
    live.id = "live-expression";
    live.style = {
      ...live.style,
      extrusionEnabled: true,
      extrusionAdvancedStyleEnabled: true,
      extrusionHeightExpression: "custom",
    };
    assert.equal(sketchesStyleForMassing(live, massing), live.style);
  });

  // A massing draw hides only Geoman's committed-feature layers, so the extruded
  // Sketches layer is what the user sees while the transient aids keep drawing
  // the next footprint's rubber band.
  it("separates Geoman's committed layers from its transient drawing aids", () => {
    const layer = (id: string, source: string) =>
      ({ id, source, type: "fill" }) as unknown as Parameters<
        typeof isGeomanCommittedDisplayLayer
      >[0];

    assert.equal(
      isGeomanCommittedDisplayLayer(layer("gm_main-polygon__fill-layer-0", "gm_main")),
      true,
    );
    assert.equal(
      isGeomanCommittedDisplayLayer(layer("gm_temporary-polygon__fill-layer-0", "gm_temporary")),
      false,
    );
    assert.equal(
      isGeomanCommittedDisplayLayer(
        layer("gm_internal-vertex_marker__circle-layer-0", "gm_internal"),
      ),
      false,
    );
    assert.equal(
      isGeomanCommittedDisplayLayer(layer("layer-sketches-extrusion", "source-sketches")),
      false,
    );
  });

  it("paints Geoman's committed layers the way the store layer draws", () => {
    const styles = [
      { ...DEFAULT_LAYER_STYLE },
      {
        ...DEFAULT_LAYER_STYLE,
        fillColor: "#ff5a36",
        fillOpacity: 0.22,
        strokeColor: "#ff3b1f",
        strokeWidth: 2.5,
        strokeOpacity: 0.6,
        strokeDash: [2, 1],
        strokeBlur: 1.5,
        circleRadius: 9,
      },
      // Per-feature simplestyle turns every channel into an expression.
      { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true, fillOpacity: 0.3 },
    ];
    // The blend-mode keys belong to the store layer's own compositing pass, and
    // the fill hairline is the fill layer's own edge: Geoman draws polygon
    // outlines on a separate line layer.
    const withoutStoreOnlyKeys = (paint: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(paint).filter(
          ([key]) => !key.endsWith("-layer-opacity") && key !== "fill-outline-color",
        ),
      );
    const set = (paint: Record<string, unknown> | null) =>
      Object.fromEntries(Object.entries(paint ?? {}).filter(([, value]) => value !== null));

    for (const style of styles) {
      for (const opacity of [1, 0.5]) {
        assert.deepEqual(
          geomanCommittedLayerPaint("fill", style, opacity),
          withoutStoreOnlyKeys(fillPaint(style, opacity)),
        );
        assert.deepEqual(
          set(geomanCommittedLayerPaint("line", style, opacity)),
          withoutStoreOnlyKeys(linePaint(style, opacity)),
        );
        assert.deepEqual(
          geomanCommittedLayerPaint("circle", style, opacity),
          circlePaint(style, opacity),
        );
      }
    }
  });

  it("resets a dash and blur the style no longer sets, and leaves symbols to Geoman", () => {
    const line = geomanCommittedLayerPaint("line", { ...DEFAULT_LAYER_STYLE }, 1);
    assert.equal(line?.["line-dasharray"], null);
    assert.equal(line?.["line-blur"], null);
    assert.equal(geomanCommittedLayerPaint("symbol", { ...DEFAULT_LAYER_STYLE }, 1), null);
    assert.equal(geomanCommittedLayerPaint("fill-extrusion", { ...DEFAULT_LAYER_STYLE }, 1), null);
  });

  it("restyles committed layers only, and fades the drawing aids", () => {
    const store = {
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#22cc66", fillOpacity: 0.4, strokeWidth: 4 },
      opacity: 0.5,
    };
    const layer = (id: string, type: string) =>
      ({ id, type, source: id.split("-")[0] }) as unknown as Parameters<
        typeof geomanDisplayLayerPaint
      >[0];

    // Committed features take the whole look.
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_main-polygon__fill-layer-0", "fill"), store),
      geomanCommittedLayerPaint("fill", store.style, store.opacity),
    );
    assert.equal(
      geomanDisplayLayerPaint(layer("gm_main-line__line-layer-0", "line"), store)["line-width"],
      4,
    );
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_main-circle_marker__circle-layer-0", "circle"), store),
      geomanCommittedLayerPaint("circle", store.style, store.opacity),
    );
    // A committed symbol has no store paint to take, so it only fades.
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_main-marker__symbol-layer-0", "symbol"), store),
      { "icon-opacity": 0.5, "text-opacity": 0.5 },
    );

    // The shape being drawn keeps Geoman's colour and width; its fill takes the
    // style's opacity so it does not cover what is traced.
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_temporary-polygon__fill-layer-0", "fill"), store),
      { "fill-opacity": 0.2 },
    );
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_temporary-polygon__line-layer-0", "line"), store),
      { "line-opacity": 0.5 },
    );
    // A shape in progress has no properties for a data-driven opacity to
    // read, so its fill takes the flat value.
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_temporary-polygon__fill-layer-0", "fill"), {
        style: { ...store.style, simpleStyleEnabled: true },
        opacity: 0.5,
      }),
      { "fill-opacity": 0.2 },
    );
    // Vertex handles and snap guides stay Geoman's, on any source.
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_temporary-vertex_marker__circle-layer-0", "circle"), store),
      { "circle-opacity": 0.5, "circle-stroke-opacity": 0.5 },
    );
    assert.deepEqual(
      geomanDisplayLayerPaint(layer("gm_main-snap_guide__line-layer-0", "line"), store),
      { "line-opacity": 0.5 },
    );
  });

  it("keeps a translucent fill translucent while a tool is armed", () => {
    const paint = geomanCommittedLayerPaint(
      "fill",
      { ...DEFAULT_LAYER_STYLE, fillOpacity: 0.2 },
      0.5,
    );
    assert.equal(paint?.["fill-opacity"], 0.1);
  });

  it("keeps a manual 2D switch when the last massing feature is removed", () => {
    const layer = sketchesLayer();
    layer.id = "2d-then-emptied";
    // A pre-existing property-driven extrusion, so the snapshot has something to
    // restore that would visibly contradict the user's later choice.
    layer.style = { ...layer.style, extrusionEnabled: true, extrusionHeightProperty: "floors" };
    const massing = { type: "FeatureCollection" as const, features: [polygon({ height: 10 })] };
    const flat = { type: "FeatureCollection" as const, features: [polygon({})] };

    layer.style = sketchesStyleForMassing(layer, massing);
    layer.style = { ...layer.style, extrusionEnabled: false, elevation3dEnabled: false };

    assert.equal(sketchesStyleForMassing(layer, flat), layer.style);
  });

  it("restores the complete pre-massing extrusion style", () => {
    const layer = sketchesLayer();
    layer.id = "custom-before-massing";
    layer.style = {
      ...layer.style,
      elevation3dEnabled: true,
      extrusionHeightProperty: "floors",
    };
    const original = structuredClone(layer.style);
    const massing = { type: "FeatureCollection" as const, features: [polygon({ height: 10 })] };
    const flat = { type: "FeatureCollection" as const, features: [polygon({})] };

    layer.style = sketchesStyleForMassing(layer, massing);
    layer.style = sketchesStyleForMassing(layer, flat);
    assert.deepEqual(layer.style, original);
  });

  // The create callback's copy can lack the id Geoman gives the imported
  // feature; storing both would duplicate the new sketch, while a separate
  // sketch drawn on an existing one's coordinates must still be kept.
  it("adds a created sketch only when the editor read does not already hold it", () => {
    const geometry = { type: "Point" as const, coordinates: [1, 2] };
    const created = { type: "Feature" as const, properties: {}, geometry };
    const editorCopy = { ...created, id: "feature-1" };
    const other = {
      type: "Feature" as const,
      id: "feature-0",
      properties: {},
      geometry: { type: "Point" as const, coordinates: [5, 5] },
    };
    const collection = (...features: Feature[]): FeatureCollection => ({
      type: "FeatureCollection",
      features,
    });
    const stored = collection(other);

    // The read already has Geoman's copy: nothing to add.
    assert.deepEqual(withCreatedSketch(collection(other, editorCopy), created, stored).features, [
      other,
      editorCopy,
    ]);
    // The read lags behind the create: add the callback copy.
    assert.deepEqual(withCreatedSketch(collection(other), created, stored).features, [
      other,
      created,
    ]);
    // An older sketch already sits on the same coordinates and the read lags:
    // the new one is still added rather than mistaken for the old one.
    const older = { ...created, id: "feature-0" };
    assert.deepEqual(withCreatedSketch(collection(older), created, collection(older)).features, [
      older,
      created,
    ]);
  });

  // A sketch stored from the id-less callback copy while the read lagged must
  // give way to Geoman's id-bearing copy on the next merge, without dropping a
  // different sketch that sits on the same coordinates.
  it("drops a stored callback copy once the editor holds it under an id", () => {
    const collection = (...features: Feature[]): FeatureCollection => ({
      type: "FeatureCollection",
      features,
    });
    const geometry = { type: "Point" as const, coordinates: [1, 2] };
    const callbackCopy: Feature = { type: "Feature", properties: {}, geometry };
    const editorCopy: Feature = { ...callbackCopy, id: "feature-1" };
    const older: Feature = { ...callbackCopy, id: "feature-0" };

    assert.deepEqual(
      withoutSupersededSketchCopies(collection(older, callbackCopy), collection(older, editorCopy))
        .features,
      [older],
    );
    // The editor has not caught up yet: the stored copy stays.
    assert.deepEqual(
      withoutSupersededSketchCopies(collection(older, callbackCopy), collection(older)).features,
      [older, callbackCopy],
    );
  });
});

describe("geoEditorShortcutsToRestore", () => {
  it("moves Rectangle and Union back to Shift after a reset to plain R and U", () => {
    assert.deepEqual(geoEditorShortcutsToRestore({ rectangle: "r", union: "u", polygon: "p" }), {
      rectangle: "shift+r",
      union: "shift+u",
    });
  });

  it("leaves the overrides and other user rebindings alone", () => {
    assert.equal(geoEditorShortcutsToRestore({ rectangle: "shift+r", union: "shift+u" }), null);
    assert.equal(geoEditorShortcutsToRestore({ rectangle: "y" }), null);
  });

  it("does not take the Shift key back from another tool that holds it", () => {
    assert.deepEqual(
      geoEditorShortcutsToRestore({ rectangle: "r", polygon: "shift+r", union: "u" }),
      { union: "shift+u" },
    );
  });
});

describe("geo-editor edit tools", () => {
  it("offers Delete Ring for removing polygon holes (#3756)", () => {
    assert.ok(getGeoEditorOptions(null).editModes?.includes("delete_ring"));
  });
});

describe("geo-editor file tools", () => {
  it("shows the Open/Save buttons by default and drops them when switched off", () => {
    assert.deepEqual(getGeoEditorOptions(null).fileModes, ["open", "save"]);
    setGeoEditorFileTools(false);
    try {
      assert.deepEqual(getGeoEditorOptions(null).fileModes, []);
    } finally {
      setGeoEditorFileTools(true);
    }
    assert.deepEqual(getGeoEditorOptions(null).fileModes, ["open", "save"]);
  });
});

describe("installGeomanActionPatches: edge-marker placement (#3382)", () => {
  type Point = { coordinate: number[]; path: (string | number)[] };
  type Helper = { getSegmentMiddlePosition(segment: { start: Point; end: Point }): Point };
  // Geoman's own placement: a screen midpoint, which on a zoomed-out globe can
  // land anywhere. The sentinel makes an unpatched call obvious.
  const geomanHelper = (): Helper => ({
    getSegmentMiddlePosition: () => ({ coordinate: [999, 999], path: ["unpatched"] }),
  });
  const segment = {
    start: {
      coordinate: [107.22092858279524, 10.364483954301832],
      path: ["geometry", "coordinates", 0, 3],
    },
    end: {
      coordinate: [108.36612999881545, 11.008320624226272],
      path: ["geometry", "coordinates", 0, 4],
    },
  };
  const assertOnEdge = (helper: Helper) => {
    const middle = helper.getSegmentMiddlePosition(segment);
    assert.equal(
      middle.coordinate[0],
      (segment.start.coordinate[0] + segment.end.coordinate[0]) / 2,
    );
    assert.ok(Math.abs(middle.coordinate[1] - 10.686572948871682) < 1e-9);
    // Geoman's insertVertex splices at the end's path, so the edge path must
    // be the start's ring with the last index replaced by -1, as Geoman builds it.
    assert.deepEqual(middle.path, ["geometry", "coordinates", 0, -1]);
  };

  it("patches the shape-markers helper as Geoman registers it", () => {
    const geoman = { actionInstances: {} as Record<string, unknown> };
    installGeomanActionPatches(geoman as never);
    const helper = geomanHelper();
    geoman.actionInstances.helper__shape_markers = helper;
    assert.equal(geoman.actionInstances.helper__shape_markers, helper);
    assertOnEdge(helper);
  });

  it("patches a helper Geoman already registered", () => {
    const helper = geomanHelper();
    const geoman = {
      actionInstances: { helper__shape_markers: helper } as Record<string, unknown>,
    };
    installGeomanActionPatches(geoman as never);
    assertOnEdge(helper);
  });

  it("leaves other action instances alone", () => {
    const geoman = { actionInstances: {} as Record<string, unknown> };
    installGeomanActionPatches(geoman as never);
    const other = geomanHelper();
    geoman.actionInstances.helper__snapping = other;
    assert.deepEqual(other.getSegmentMiddlePosition(segment).path, ["unpatched"]);
  });
});
