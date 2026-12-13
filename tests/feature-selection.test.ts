import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, Polygon } from "geojson";
import {
  applySelectionMode,
  featureSelectionId,
  invertSelection,
  matchFeaturesByExpression,
  useAppStore,
} from "@geolibre/core";
import { matchFeaturesByLocation } from "../packages/processing/src/vector-tools";
import {
  activateLayerPreservingSelection,
  applyMatchedSelection,
  openLayerAttributeTable,
} from "../apps/geolibre-desktop/src/lib/selection-actions";
import {
  featuresIntersectingPolygon,
  CAMERA_HANDLERS,
  keepsFeatureSelectionActive,
  selectionModeFromModifiers,
  suspendedCameraHandlers,
} from "../packages/map/src/feature-selection";
import { NULL_GEOMETRY } from "./helpers/null-geometry";

const point = (
  coords: [number, number],
  properties: Record<string, unknown> = {},
  id?: string | number,
): Feature => ({
  type: "Feature",
  ...(id !== undefined ? { id } : {}),
  properties,
  geometry: { type: "Point", coordinates: coords },
});

const polygon = (ring: [number, number][]): Feature => ({
  type: "Feature",
  properties: {},
  geometry: { type: "Polygon", coordinates: [ring] },
});

describe("featureSelectionId", () => {
  it("uses the feature id when present, else the array index", () => {
    assert.equal(featureSelectionId(point([0, 0], {}, "abc"), 3), "abc");
    assert.equal(featureSelectionId(point([0, 0], {}, 7), 3), "7");
    assert.equal(featureSelectionId(point([0, 0]), 3), "3");
  });
});

describe("applySelectionMode", () => {
  const current = ["a", "b", "c"];

  it("'new' replaces the selection with the matches", () => {
    assert.deepEqual(applySelectionMode(current, ["c", "d"], "new"), ["c", "d"]);
  });

  it("'add' appends unseen matches after the current ids", () => {
    assert.deepEqual(applySelectionMode(current, ["c", "d"], "add"), ["a", "b", "c", "d"]);
  });

  it("'remove' drops matched ids from the current selection", () => {
    assert.deepEqual(applySelectionMode(current, ["b", "z"], "remove"), ["a", "c"]);
  });

  it("'intersect' keeps only ids in both, preserving current order", () => {
    assert.deepEqual(applySelectionMode(current, ["c", "a", "z"], "intersect"), ["a", "c"]);
  });

  it("deduplicates repeated matches", () => {
    assert.deepEqual(applySelectionMode([], ["x", "x", "y"], "new"), ["x", "y"]);
  });

  it("deduplicates a degenerate current selection in remove/intersect", () => {
    assert.deepEqual(applySelectionMode(["a", "a", "b"], ["b"], "remove"), ["a"]);
    assert.deepEqual(applySelectionMode(["a", "a", "b"], ["a"], "intersect"), ["a"]);
  });
});

describe("invertSelection", () => {
  it("selects the complement in layer order", () => {
    assert.deepEqual(invertSelection(["1", "2", "3", "4"], ["2", "4"]), ["1", "3"]);
  });

  it("selects everything when nothing is selected", () => {
    assert.deepEqual(invertSelection(["1", "2"], []), ["1", "2"]);
  });
});

describe("matchFeaturesByExpression", () => {
  const features = [
    point([0, 0], { pop: 50 }, "small"),
    point([1, 1], { pop: 500 }, "big"),
    point([2, 2], { pop: 5000 }),
  ];

  it("returns the selection ids of matching features", () => {
    const result = matchFeaturesByExpression(features, '[">", ["get", "pop"], 100]');
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, ["big", "2"]);
    assert.equal(result.errorCount, 0);
  });

  it("reports an empty source as not ok without errors", () => {
    const result = matchFeaturesByExpression(features, "   ");
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.ids, []);
  });

  it("reports compile failures with their messages", () => {
    const result = matchFeaturesByExpression(features, '["nope", 1]');
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  });

  it("enforces a boolean result: non-boolean values fail per feature", () => {
    // The boolean property spec compiles a bare ["get", ...] with a runtime
    // assertion, so every non-boolean evaluation throws and is counted
    // instead of silently selecting truthy values.
    const result = matchFeaturesByExpression(features, '["get", "pop"]');
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, []);
    assert.equal(result.errorCount, features.length);
  });

  it("counts per-feature runtime failures as non-matches", () => {
    const mixed = [
      point([0, 0], { flag: true }, "yes"),
      point([1, 1], { flag: "not-a-boolean" }, "bad"),
    ];
    const result = matchFeaturesByExpression(mixed, '["boolean", ["get", "flag"]]');
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, ["yes"]);
    assert.equal(result.errorCount, 1);
  });

  it("substitutes @ variables before compiling", () => {
    const result = matchFeaturesByExpression(features, '[">", ["get", "pop"], "@threshold"]', {
      variables: [{ token: "@threshold", value: 1000 }],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, ["2"]);
  });

  it("evaluates ['zoom'] at the given zoom", () => {
    const result = matchFeaturesByExpression(features, '[">", ["zoom"], 10]', {
      zoom: 12,
    });
    assert.equal(result.ok, true);
    assert.equal(result.ids.length, features.length);
  });
});

describe("matchFeaturesByLocation", () => {
  const box = polygon([
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
    [0, 0],
  ]);
  const inside = point([5, 5], {}, "inside");
  const outside = point([20, 20], {}, "outside");

  it("matches intersecting features against any filter feature", () => {
    const { matches, unevaluableDropped } = matchFeaturesByLocation(
      [inside, outside],
      [box],
      "intersects",
    );
    assert.deepEqual(matches, [true, false]);
    assert.equal(unevaluableDropped, 0);
  });

  it("supports within", () => {
    const { matches } = matchFeaturesByLocation([inside, outside], [box], "within");
    assert.deepEqual(matches, [true, false]);
  });

  it("contains is directional: polygon contains point, not the reverse", () => {
    const { matches } = matchFeaturesByLocation([box], [inside], "contains");
    assert.deepEqual(matches, [true]);
    const reversed = matchFeaturesByLocation([inside], [box], "contains");
    assert.deepEqual(reversed.matches, [false]);
  });

  it("disjoint is the complement of intersects", () => {
    const { matches } = matchFeaturesByLocation([inside, outside], [box], "disjoint");
    assert.deepEqual(matches, [false, true]);
  });

  it("never matches features without geometry", () => {
    const bare = { type: "Feature", properties: {}, geometry: null } as never;
    const { matches } = matchFeaturesByLocation([bare], [box], "intersects");
    assert.deepEqual(matches, [false]);
    const disjoint = matchFeaturesByLocation([bare], [box], "disjoint");
    assert.deepEqual(disjoint.matches, [false]);
  });

  it("with an empty filter layer, disjoint keeps everything and intersects nothing", () => {
    assert.deepEqual(matchFeaturesByLocation([inside], [], "intersects").matches, [false]);
    assert.deepEqual(matchFeaturesByLocation([inside], [], "disjoint").matches, [true]);
  });

  it("excludes unevaluable pairs from disjoint and counts them", () => {
    // A geometry type Turf cannot evaluate: the pair throws, so disjoint must
    // not claim "no intersection" for it.
    const weird = {
      type: "Feature",
      properties: {},
      geometry: { type: "Weird", coordinates: [5, 5] },
    } as never;
    const result = matchFeaturesByLocation([weird], [box], "disjoint");
    assert.deepEqual(result.matches, [false]);
    assert.equal(result.unevaluableDropped, 1);
  });

  it("preserves unindexed filter handling for disjoint when using spatial indexing", () => {
    const weirdFilter = {
      type: "Feature",
      properties: {},
      geometry: { type: "Weird", coordinates: [5, 5] },
    } as never;
    const farPoint = point([120, 40], {}, "far");
    const result = matchFeaturesByLocation([inside, farPoint], [box, weirdFilter], "disjoint");
    // `inside` matches `box` so disjoint is false (not dropped as unevaluable);
    // `farPoint` does not match `box` and hits unindexed `weirdFilter` which throws -> dropped!
    assert.deepEqual(result.matches, [false, false]);
    assert.equal(result.unevaluableDropped, 1);

    // A filter with a finite bbox that still throws inside Turf (e.g. polygon with an empty hole)
    // must still be treated as unevaluable under disjoint even when preceded by a safe, disjoint filter.
    const emptyHolePoly = {
      type: "Feature",
      properties: {},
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
          [],
        ],
      },
    } as never;
    const safeDisjointPoint = point([10, 10], {}, "safe-pt");
    const finiteBadFilter = matchFeaturesByLocation(
      [farPoint],
      [safeDisjointPoint, emptyHolePoly],
      "disjoint",
    );
    assert.deepEqual(finiteBadFilter.matches, [false]);
    assert.equal(finiteBadFilter.unevaluableDropped, 1);

    // An unsafe MultiPolygon input with a finite bbox must still be scanned against all filters
    // under disjoint (e.g. safe point first, then safe polygon that throws against the empty part).
    const emptyPartMultiPoly = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiPolygon",
        coordinates: [
          [],
          [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        ],
      },
    } as never;
    const farBox = polygon([
      [20, 20],
      [21, 20],
      [21, 21],
      [20, 21],
      [20, 20],
    ]);
    const unsafeInputResult = matchFeaturesByLocation(
      [emptyPartMultiPoly],
      [safeDisjointPoint, farBox],
      "disjoint",
    );
    assert.deepEqual(unsafeInputResult.matches, [false]);
    assert.equal(unsafeInputResult.unevaluableDropped, 1);
  });

  it("handles many filter polygons accurately via StaticRTree", () => {
    const filters = Array.from({ length: 200 }, (_, i) =>
      polygon([
        [i * 2, 0],
        [i * 2 + 1, 0],
        [i * 2 + 1, 1],
        [i * 2, 1],
        [i * 2, 0],
      ]),
    );
    const inputs = [point([0.5, 0.5]), point([1.5, 0.5]), point([398.5, 0.5]), point([-5, -5])];
    assert.deepEqual(matchFeaturesByLocation(inputs, filters, "intersects").matches, [
      true,
      false,
      true,
      false,
    ]);
    assert.deepEqual(matchFeaturesByLocation(inputs, filters, "disjoint").matches, [
      false,
      true,
      false,
      true,
    ]);
  });
});

describe("applyMatchedSelection", () => {
  const seed = (selectedLayerId: string | null, ids: string[]) => {
    useAppStore.setState({
      selectedLayerId,
      selectedFeatureIds: ids,
      selectedFeatureId: ids.at(-1) ?? null,
    });
  };

  it("combines with the current selection when the target layer holds it", () => {
    seed("L1", ["a"]);
    const size = applyMatchedSelection("L1", ["b"], "add");
    assert.equal(size, 2);
    const state = useAppStore.getState();
    assert.equal(state.selectedLayerId, "L1");
    assert.deepEqual(state.selectedFeatureIds, ["a", "b"]);
    assert.equal(state.selectedFeatureId, "b");
  });

  it("ignores another layer's selection instead of mixing per-layer ids", () => {
    seed("L1", ["a", "b"]);
    const size = applyMatchedSelection("L2", ["b", "c"], "add");
    // "b" from L1 must not leak into L2's selection: ids are per-layer.
    assert.equal(size, 2);
    assert.deepEqual(useAppStore.getState().selectedFeatureIds, ["b", "c"]);
  });

  it("survives selectLayer's selection-clearing side effect", () => {
    seed("L1", ["a"]);
    applyMatchedSelection("L2", ["x"], "new");
    const state = useAppStore.getState();
    // selectLayer must run before selectFeatures; a reordering regression
    // would leave the selection empty here.
    assert.equal(state.selectedLayerId, "L2");
    assert.deepEqual(state.selectedFeatureIds, ["x"]);
  });

  it("remove on another layer yields an empty selection on the target", () => {
    seed("L1", ["a"]);
    const size = applyMatchedSelection("L2", ["a"], "remove");
    assert.equal(size, 0);
    const state = useAppStore.getState();
    assert.equal(state.selectedLayerId, "L2");
    assert.deepEqual(state.selectedFeatureIds, []);
    assert.equal(state.selectedFeatureId, null);
  });
});

describe("openLayerAttributeTable", () => {
  const seed = (selectedLayerId: string | null, ids: string[]) => {
    useAppStore.setState((s) => ({
      selectedLayerId,
      selectedFeatureIds: ids,
      selectedFeatureId: ids.at(-1) ?? null,
      ui: { ...s.ui, attributeTableOpen: false },
    }));
  };

  it("keeps the selection when the layer already holds it", () => {
    // Select by expression on L1, then Layer actions -> Open attribute table:
    // the table must open on the existing selection, not clear it.
    seed("L1", ["a", "b"]);
    applyMatchedSelection("L1", ["c"], "add");
    openLayerAttributeTable("L1");
    const state = useAppStore.getState();
    assert.equal(state.ui.attributeTableOpen, true);
    assert.equal(state.selectedLayerId, "L1");
    assert.deepEqual(state.selectedFeatureIds, ["a", "b", "c"]);
    assert.equal(state.selectedFeatureId, "c");
  });

  it("activates another layer and drops the old layer's per-layer ids", () => {
    seed("L1", ["a"]);
    openLayerAttributeTable("L2");
    const state = useAppStore.getState();
    assert.equal(state.ui.attributeTableOpen, true);
    assert.equal(state.selectedLayerId, "L2");
    assert.deepEqual(state.selectedFeatureIds, []);
    assert.equal(state.selectedFeatureId, null);
  });
});

describe("activateLayerPreservingSelection", () => {
  const seed = (selectedLayerId: string | null, ids: string[]) => {
    useAppStore.setState({
      selectedLayerId,
      selectedFeatureIds: ids,
      selectedFeatureId: ids.at(-1) ?? null,
    });
  };

  it("keeps the selection when the layer is already active", () => {
    // Select by expression on L1, then Layer actions -> Open Style panel /
    // Open in Processing / Style Manager: the selection must survive.
    seed("L1", ["a", "b"]);
    activateLayerPreservingSelection("L1");
    const state = useAppStore.getState();
    assert.equal(state.selectedLayerId, "L1");
    assert.deepEqual(state.selectedFeatureIds, ["a", "b"]);
    assert.equal(state.selectedFeatureId, "b");
  });

  it("activates another layer and drops the old layer's per-layer ids", () => {
    seed("L1", ["a"]);
    activateLayerPreservingSelection("L2");
    const state = useAppStore.getState();
    assert.equal(state.selectedLayerId, "L2");
    assert.deepEqual(state.selectedFeatureIds, []);
    assert.equal(state.selectedFeatureId, null);
  });

  it("is what the layer row and its actions menu use to activate a layer", () => {
    // A bare selectLayer(layer.id) in these menus wipes the selection on the
    // active layer; they must go through the preserving helper instead.
    for (const file of ["LayerActionsMenu.tsx", "LayerRow.tsx"]) {
      const source = readFileSync(
        new URL(
          `../apps/geolibre-desktop/src/components/panels/layer-panel/${file}`,
          import.meta.url,
        ),
        "utf8",
      );
      assert.doesNotMatch(source, /\bselectLayer\(layer\.id\)/, file);
      assert.match(source, /activateLayerPreservingSelection\(layer\.id\)/, file);
    }
  });
});

describe("map feature selection", () => {
  it("keeps click selection armed while drawn shapes remain one-shot", () => {
    assert.equal(keepsFeatureSelectionActive("single"), true);
    assert.equal(keepsFeatureSelectionActive("rectangle"), false);
    assert.equal(keepsFeatureSelectionActive("polygon"), false);
    assert.equal(keepsFeatureSelectionActive("freehand"), false);
    assert.equal(keepsFeatureSelectionActive("radius"), false);
  });

  it("suspends box zoom during click selection so Shift reaches the tool", () => {
    // MapLibre's box-zoom handler claims every Shift+left-drag and suppresses
    // the trailing `click` even when the pointer never moved. Leaving it
    // enabled swallowed Shift+click and Shift+Alt+click outright, so "add" and
    // "intersect" could never fire.
    assert.deepEqual(suspendedCameraHandlers("single"), ["boxZoom"]);
    // The camera still pans and zooms between clicks — the tool stays armed.
    assert.ok(!suspendedCameraHandlers("single").includes("dragPan"));
    assert.ok(!suspendedCameraHandlers("single").includes("scrollZoom"));
  });

  it("freezes the whole camera while a shape is being drawn", () => {
    for (const shape of ["rectangle", "polygon", "freehand", "radius"] as const) {
      assert.deepEqual(suspendedCameraHandlers(shape), CAMERA_HANDLERS);
    }
  });

  it("maps QGIS-style modifiers to selection modes", () => {
    assert.equal(selectionModeFromModifiers(false, false), "new");
    assert.equal(selectionModeFromModifiers(true, false), "add");
    assert.equal(selectionModeFromModifiers(false, true), "remove");
    assert.equal(selectionModeFromModifiers(true, true), "intersect");
  });

  it("selects points and lines intersecting a drawn polygon", () => {
    const features: Feature[] = [
      point([1, 1], {}, "point"),
      {
        type: "Feature",
        id: "line",
        properties: {},
        geometry: {
          type: "LineString",
          coordinates: [
            [-1, 1],
            [1, 1],
          ],
        },
      },
      point([5, 5], {}, "outside"),
    ];
    const selectionPolygon: Polygon = {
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
    assert.deepEqual(featuresIntersectingPolygon(features, selectionPolygon), ["point", "line"]);
  });

  it("falls back to the feature index for an id-less match and skips null geometry", () => {
    const features: Feature[] = [
      point([1, 1], {}, "explicit"),
      // No id: featureSelectionId falls back to the array index, "1".
      point([1.5, 1.5]),
      // Inside the polygon's bounds but carrying no geometry to test.
      { type: "Feature", id: "no-geometry", properties: {}, geometry: NULL_GEOMETRY },
      point([5, 5], {}, "outside"),
    ];
    const selectionPolygon: Polygon = {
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
    assert.deepEqual(featuresIntersectingPolygon(features, selectionPolygon), ["explicit", "1"]);
  });
});
