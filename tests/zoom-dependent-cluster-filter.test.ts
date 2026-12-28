import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type LayerStyle } from "@geolibre/core";
import { authoredClusterInput } from "../packages/map/src/cluster-input";
import { hasZoomDependentClusterFilter } from "../packages/map/src/layer-sync";

function clusteredPointLayer(
  patch: Partial<GeoLibreLayer> = {},
  style: Partial<LayerStyle> = {},
): GeoLibreLayer {
  return {
    id: "points",
    name: "points",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE, pointRenderer: "cluster", ...style },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { action: "zoom" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    },
    ...patch,
  } as GeoLibreLayer;
}

describe("hasZoomDependentClusterFilter", () => {
  it("spots a clustered layer whose filter reads the zoom", () => {
    const layer = clusteredPointLayer({ filterExpression: [">=", ["zoom"], 8] });

    assert.equal(hasZoomDependentClusterFilter([layer]), true);
  });

  it("ignores a clustered layer whose filter does not", () => {
    const layer = clusteredPointLayer({ filterExpression: ["==", ["get", "action"], "pan"] });

    assert.equal(hasZoomDependentClusterFilter([layer]), false);
  });

  it("ignores a zoom-dependent filter on a layer that is not clustered", () => {
    const layer = clusteredPointLayer(
      { filterExpression: [">=", ["zoom"], 8] },
      {
        pointRenderer: "single",
      },
    );

    assert.equal(hasZoomDependentClusterFilter([layer]), false);
  });

  it('does not mistake a literal value of "zoom" for the zoom operator', () => {
    // A categorical Quick Filter compiles to ["in", ["get", f], ["literal", …]],
    // so a field whose selected value is the string "zoom" would otherwise
    // attach a listener and re-derive the cluster source on every zoom.
    const layer = clusteredPointLayer({
      quickFilters: [{ id: "q1", field: "action", kind: "categorical", values: ["zoom", "pan"] }],
    });

    assert.equal(hasZoomDependentClusterFilter([layer]), false);
  });

  it('does not mistake a single-value literal of "zoom" either', () => {
    const layer = clusteredPointLayer({
      quickFilters: [{ id: "q1", field: "action", kind: "categorical", values: ["zoom"] }],
    });

    assert.equal(hasZoomDependentClusterFilter([layer]), false);
  });

  it("still sees the zoom beside a literal that mentions it", () => {
    const layer = clusteredPointLayer({
      filterExpression: [
        "all",
        [">=", ["zoom"], 8],
        ["in", ["get", "action"], ["literal", ["zoom"]]],
      ],
    });

    assert.equal(hasZoomDependentClusterFilter([layer]), true);
  });

  it("ignores a layer with no authored filter at all", () => {
    assert.equal(hasZoomDependentClusterFilter([clusteredPointLayer()]), false);
  });
});

describe("authoredClusterInput", () => {
  const layer = clusteredPointLayer({
    geojson: {
      type: "FeatureCollection",
      features: Array.from({ length: 12 }, (_, i) => ({
        type: "Feature",
        properties: { n: i },
        geometry: { type: "Point", coordinates: [i, 0] },
      })),
    },
  });
  const inputFor = (filterExpression: unknown[]) =>
    authoredClusterInput({ ...layer, filterExpression } as GeoLibreLayer, 5);

  it("gives every map of a split view its own points, and the same ones each time", () => {
    // A new object for the same points would make the map cluster them again.
    const maps = Array.from({ length: 12 }, (_, n) => ["==", ["get", "n"], n]);
    const first = maps.map(inputFor);
    assert.deepEqual(
      first.map((input) => input?.features.map((feature) => feature.properties?.n)),
      maps.map((_, n) => [n]),
    );
    assert.deepEqual(
      maps.map((filter, n) => inputFor(filter) === first[n]),
      maps.map(() => true),
    );
  });

  it("lets go of old results while a filter is being tried out", () => {
    const most = (n: number) => inputFor(["!=", ["get", "n"], n]);
    const first = most(0);
    assert.equal(most(0) === first, true);
    most(1);
    most(2);
    assert.equal(most(0) === first, false);
  });

  it("keeps the result in use while other filters are tried out", () => {
    const most = (n: number) => inputFor(["!=", ["get", "n"], n]);
    most(0);
    const inUse = inputFor(["<", ["get", "n"], 6]);
    const tried = inputFor([">", ["get", "n"], 8]);
    assert.equal(inputFor(["<", ["get", "n"], 6]) === inUse, true);
    // 11 + 6 + 3 features are held, and 24 may be: these two let go of the 11 and the 3.
    inputFor([">=", ["get", "n"], 6]);
    inputFor([">=", ["get", "n"], 2]);
    assert.equal(inputFor(["<", ["get", "n"], 6]) === inUse, true);
    assert.equal(inputFor([">", ["get", "n"], 8]) === tried, false);
  });

  it("lets go of old results that hold no features", () => {
    // Results that keep the same features are one object, so the evicted key can
    // only be told by its filter running again.
    let runs = 0;
    const features = layer.geojson!.features;
    const watched = {
      ...layer,
      geojson: {
        ...layer.geojson!,
        get features() {
          runs += 1;
          return features;
        },
      },
    };
    const runsFor = (n: number) => {
      const before = runs;
      authoredClusterInput(
        { ...watched, filterExpression: ["==", ["get", "n"], -1 - n] } as GeoLibreLayer,
        5,
      );
      return runs - before;
    };
    runsFor(0);
    assert.equal(runsFor(0), 0);
    for (let n = 1; n <= 100; n += 1) runsFor(n);
    assert.ok(runsFor(0) > 0);
  });
});
