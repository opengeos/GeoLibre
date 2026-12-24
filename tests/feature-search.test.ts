import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { featureCollectionToGeoArrow, type GeoLibreLayer } from "@geolibre/core";
import {
  holdsOwnedSelection,
  isSearchableLayer,
  searchLayerFeatures,
  searchableText,
} from "../apps/geolibre-desktop/src/lib/feature-search";

/** Build a point feature carrying `properties`, optionally with a stable id. */
function point(properties: Record<string, unknown>, id?: string | number): Feature {
  return {
    type: "Feature",
    ...(id === undefined ? {} : { id }),
    properties,
    geometry: { type: "Point", coordinates: [0, 0] },
  };
}

/** Build a minimal geojson store layer around `features`. */
function layer(
  id: string,
  name: string,
  features: Feature<Geometry | null>[],
  overrides: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  const geojson: FeatureCollection = {
    type: "FeatureCollection",
    features: features as Feature[],
  };
  return {
    id,
    name,
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: {},
    metadata: {},
    geojson,
    ...overrides,
  } as GeoLibreLayer;
}

const CITIES = layer("cities", "US Cities", [
  point({ name: "Springfield", state: "IL", pop: 116250 }),
  point({ name: "Spring Valley", state: "NV", pop: 39000 }),
  point({ name: "Chicago", state: "IL", pop: 2746000 }),
]);

describe("searchableText", () => {
  it("keeps strings and stringifies finite numbers, booleans, and bigints", () => {
    assert.equal(searchableText("well A-12"), "well A-12");
    assert.equal(searchableText(42), "42");
    assert.equal(searchableText(-0.5), "-0.5");
    assert.equal(searchableText(true), "true");
    assert.equal(searchableText(10n), "10");
  });

  it("skips a data URL, which is an embedded blob rather than text", () => {
    assert.equal(searchableText("data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ"), null);
    // The URL scheme is case-insensitive, so this is the same blob.
    assert.equal(searchableText("DATA:image/jpeg;base64,/9j/4AAQSkZJRgABAQ"), null);
    // A value that merely mentions the word is ordinary text.
    assert.equal(searchableText("data collection site"), "data collection site");
  });

  it("skips values with no useful text form", () => {
    for (const value of [null, undefined, NaN, Infinity, { a: 1 }, [1, 2]]) {
      assert.equal(searchableText(value), null, `expected ${String(value)} to be skipped`);
    }
  });
});

describe("isSearchableLayer", () => {
  it("accepts a visible layer carrying features", () => {
    assert.equal(isSearchableLayer(CITIES), true);
  });

  it("skips hidden layers and layers with no local features", () => {
    assert.equal(
      isSearchableLayer(
        layer("h", "Hidden", CITIES.geojson!.features, {
          visible: false,
        }),
      ),
      false,
    );
    // A tile-backed layer holds nothing in the store.
    assert.equal(isSearchableLayer(layer("tiles", "Basemap", [], { type: "vector-tiles" })), false);
    assert.equal(isSearchableLayer(layer("empty", "Empty", [])), false);
  });
});

describe("searchLayerFeatures — matching", () => {
  it("matches any string or numeric field, case-insensitively", () => {
    const byName = searchLayerFeatures([CITIES], "chicago");
    assert.equal(byName.length, 1);
    assert.equal(byName[0].matches.length, 1);
    assert.equal(byName[0].matches[0].field, "name");
    assert.equal(byName[0].matches[0].value, "Chicago");

    const byNumber = searchLayerFeatures([CITIES], "2746000");
    assert.equal(byNumber[0].matches[0].field, "pop");
  });

  it("labels the group with the layer and carries the selection id", () => {
    const [group] = searchLayerFeatures([CITIES], "springfield");
    assert.equal(group.layerId, "cities");
    assert.equal(group.layerName, "US Cities");
    // No feature id on the source feature, so the index is the selection id.
    assert.equal(group.matches[0].featureId, "0");
    assert.equal(group.matches[0].kind, "exact");
  });

  it("prefers an explicit feature id over the index", () => {
    const wells = layer("wells", "Wells", [point({ name: "Alpha" }, "well-7")]);
    const [group] = searchLayerFeatures([wells], "alpha");
    assert.equal(group.matches[0].featureId, "well-7");
  });

  it("ranks exact before prefix before contains", () => {
    const codes = layer("codes", "Codes", [
      point({ code: "unspring" }),
      point({ code: "springfield" }),
      point({ code: "spring" }),
    ]);
    const [group] = searchLayerFeatures([codes], "spring");
    assert.deepEqual(
      group.matches.map((match) => match.value),
      ["spring", "springfield", "unspring"],
    );
    assert.deepEqual(
      group.matches.map((match) => match.kind),
      ["exact", "prefix", "contains"],
    );
  });

  it("puts the shorter value first within a rank", () => {
    const countries = layer("countries", "Countries", [
      point({ name: "Indonesia" }),
      point({ name: "India" }),
      point({ name: "Indeterminate" }),
    ]);
    const [group] = searchLayerFeatures([countries], "ind");
    assert.deepEqual(
      group.matches.map((match) => match.value),
      ["India", "Indonesia", "Indeterminate"],
    );
  });

  it("reports a feature once, on its best-ranked field", () => {
    const dup = layer("dup", "Dup", [point({ code: "A12-extra", label: "A12" })]);
    const [group] = searchLayerFeatures([dup], "a12");
    assert.equal(group.matches.length, 1);
    assert.equal(group.matches[0].kind, "exact");
    assert.equal(group.matches[0].field, "label");
  });

  it("returns nothing for a query shorter than the minimum", () => {
    assert.deepEqual(searchLayerFeatures([CITIES], "c"), []);
    assert.deepEqual(searchLayerFeatures([CITIES], "  "), []);
  });

  it("returns nothing when no layer matches", () => {
    assert.deepEqual(searchLayerFeatures([CITIES], "reykjavik"), []);
  });
});

describe("searchLayerFeatures — field visibility", () => {
  it("skips fields marked hidden or excluded", () => {
    const secret = layer("secret", "Secret", [point({ owner: "Ada", ssn: "Ada-123" })], {
      fieldVisibility: { owner: "hidden" },
    });
    assert.deepEqual(searchLayerFeatures([secret], "ada")[0].matches[0].field, "ssn");

    const gone = layer("gone", "Gone", [point({ owner: "Ada" })], {
      fieldVisibility: { owner: "excluded" },
    });
    assert.deepEqual(searchLayerFeatures([gone], "ada"), []);
  });
});

describe("searchLayerFeatures — group visibility", () => {
  it("skips a visible layer whose parent group is hidden", () => {
    const grouped = layer("grouped", "Grouped", [point({ name: "Site A" })], {
      groupId: "g1",
    });
    const groups = [
      { id: "g1", name: "Group", visible: false, opacity: 1 },
    ] as unknown as NonNullable<Parameters<typeof searchLayerFeatures>[2]>["groups"];
    assert.equal(searchLayerFeatures([grouped], "site").length, 1);
    assert.deepEqual(searchLayerFeatures([grouped], "site", { groups }), []);
  });

  it("keeps a layer whose parent group is visible", () => {
    const grouped = layer("grouped", "Grouped", [point({ name: "Site A" })], {
      groupId: "g1",
    });
    const groups = [
      { id: "g1", name: "Group", visible: true, opacity: 1 },
    ] as unknown as NonNullable<Parameters<typeof searchLayerFeatures>[2]>["groups"];
    assert.equal(searchLayerFeatures([grouped], "site", { groups }).length, 1);
  });
});

describe("searchLayerFeatures — internal fields", () => {
  it("skips the photo thumbnail, full image, and internal keys", () => {
    const photos = layer("photos", "Photos", [
      point({
        name: "IMG_0042.jpg",
        photo: "data:image/jpeg;base64,c2l0ZQ",
        photo_full: "data:image/jpeg;base64,c2l0ZQ",
        __geolibre_id: "site-7",
      }),
    ]);
    // "site" is the base64 payload of each of those values, and the internal
    // key's own value; only a field the user authored may answer for it.
    assert.deepEqual(searchLayerFeatures([photos], "site"), []);
    assert.equal(searchLayerFeatures([photos], "img_0042")[0].matches[0].field, "name");
  });
});

describe("holdsOwnedSelection", () => {
  const owned = { layerId: "cities", featureId: "3" };

  it("holds while the selection is exactly the feature that was picked", () => {
    assert.equal(
      holdsOwnedSelection(owned, { selectedLayerId: "cities", selectedFeatureIds: ["3"] }),
      true,
    );
  });

  it("lets go once the selection moved elsewhere", () => {
    // Picked here, then another feature picked in the attribute table.
    assert.equal(
      holdsOwnedSelection(owned, { selectedLayerId: "cities", selectedFeatureIds: ["9"] }),
      false,
    );
    // Or another layer became the active one.
    assert.equal(
      holdsOwnedSelection(owned, { selectedLayerId: "roads", selectedFeatureIds: ["3"] }),
      false,
    );
    // Or the selection grew past the one feature this box picked.
    assert.equal(
      holdsOwnedSelection(owned, { selectedLayerId: "cities", selectedFeatureIds: ["3", "4"] }),
      false,
    );
    // Or it was cleared already.
    assert.equal(
      holdsOwnedSelection(owned, { selectedLayerId: null, selectedFeatureIds: [] }),
      false,
    );
  });

  it("never holds when this box picked nothing", () => {
    assert.equal(
      holdsOwnedSelection(null, { selectedLayerId: "cities", selectedFeatureIds: ["3"] }),
      false,
    );
  });
});

describe("searchLayerFeatures — caps", () => {
  it("caps rows per layer and flags the group as partial", () => {
    const many = layer(
      "many",
      "Many",
      Array.from({ length: 20 }, (_, i) => point({ name: `Site ${i}` })),
    );
    const [group] = searchLayerFeatures([many], "site", { maxPerLayer: 3 });
    assert.equal(group.matches.length, 3);
    // The layer holds matches the group does not show, so it reads as partial.
    assert.equal(group.truncated, true);
  });

  it("does not mark a group partial when every match fits", () => {
    const few = layer(
      "few",
      "Few",
      Array.from({ length: 3 }, (_, i) => point({ name: `Site ${i}` })),
    );
    const [group] = searchLayerFeatures([few], "site", { maxPerLayer: 5 });
    assert.equal(group.matches.length, 3);
    assert.equal(group.truncated, false);
  });

  it("stops at the feature ceiling and marks the group truncated", () => {
    const many = layer(
      "many",
      "Many",
      Array.from({ length: 100 }, (_, i) => point({ name: `Site ${i}` })),
    );
    const [group] = searchLayerFeatures([many], "site", {
      maxPerLayer: 50,
      maxFeaturesPerLayer: 10,
    });
    assert.equal(group.truncated, true);
    assert.equal(group.matches.length, 10);
  });

  it("enforces the per-layer budget on a layer smaller than one check interval", () => {
    const few = layer(
      "few",
      "Few",
      Array.from({ length: 10 }, (_, i) => point({ name: `Site ${i}` })),
    );
    let ticks = 0;
    const [group] = searchLayerFeatures([few], "site", {
      maxPerLayer: 10,
      layerBudgetMs: 10,
      totalBudgetMs: 100_000,
      now: () => (ticks += 1000),
    });
    assert.equal(group.truncated, true);
    // The first feature is read, then the clock is checked and the scan stops.
    assert.equal(group.matches.length, 1);
  });

  it("stops when the per-layer time budget is spent", () => {
    const many = layer(
      "many",
      "Many",
      Array.from({ length: 5000 }, (_, i) => point({ name: `Site ${i}` })),
    );
    // A clock that jumps a second per read blows the budget at the first check.
    // The call-wide budget is left generous so this exercises the per-layer one.
    let ticks = 0;
    const [group] = searchLayerFeatures([many], "site", {
      maxPerLayer: 5000,
      layerBudgetMs: 10,
      totalBudgetMs: 100_000,
      now: () => (ticks += 1000),
    });
    assert.equal(group.truncated, true);
    assert.ok(group.matches.length < 5000);
  });

  it("stops scanning further layers once the whole call's budget is spent", () => {
    const layers = Array.from({ length: 6 }, (_, i) =>
      layer(`l${i}`, `Layer ${i}`, [point({ name: "Site A" })]),
    );
    // A clock that jumps 50ms per read exhausts a 120ms total budget quickly,
    // whatever the per-layer budget allows.
    let ticks = 0;
    const groups = searchLayerFeatures(layers, "site", {
      maxLayers: 6,
      totalBudgetMs: 120,
      now: () => (ticks += 50),
    });
    assert.ok(groups.length > 0);
    assert.ok(groups.length < 6, `expected fewer than 6 groups, got ${groups.length}`);
  });

  it("caps the number of layers reported", () => {
    const layers = Array.from({ length: 6 }, (_, i) =>
      layer(`l${i}`, `Layer ${i}`, [point({ name: "Site A" })]),
    );
    assert.equal(searchLayerFeatures(layers, "site", { maxLayers: 2 }).length, 2);
  });

  it("scans each layer independently, so one big layer cannot starve the rest", () => {
    const big = layer(
      "big",
      "Big",
      Array.from({ length: 5000 }, (_, i) => point({ name: `Site ${i}` })),
    );
    const small = layer("small", "Small", [point({ name: "Site zzz" })]);
    const groups = searchLayerFeatures([big, small], "site", {
      maxFeaturesPerLayer: 10,
      maxPerLayer: 3,
      totalBudgetMs: 100_000,
    });
    assert.deepEqual(
      groups.map((group) => group.layerId),
      ["big", "small"],
    );
    assert.equal(groups[1].truncated, false);
  });
});

describe("searchLayerFeatures: spatial extent filter", () => {
  const placed = layer("places", "Placed Sites", [
    {
      type: "Feature",
      id: "knox",
      properties: { name: "Station Knoxville" },
      geometry: { type: "Point", coordinates: [-83.92, 35.96] },
    },
    {
      type: "Feature",
      id: "nyc",
      properties: { name: "Station New York" },
      geometry: { type: "Point", coordinates: [-74.01, 40.71] },
    },
    {
      type: "Feature",
      id: "region",
      properties: { name: "Station Regional Polygon" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-86, 35],
            [-83.8, 35],
            [-83.8, 36.1],
            [-86, 36.1],
            [-86, 35],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "null-geom",
      properties: { name: "Station Unlocated" },
      geometry: null,
    },
  ]);

  it("limits matches to features intersecting bounds and excludes null-geometry rows", () => {
    const knoxville = [-84.5, 35.8, -83.5, 36.2];
    const [group] = searchLayerFeatures([placed], "station", { bounds: knoxville });
    assert.ok(group);
    assert.deepEqual(group.matches.map((m) => m.featureId).sort(), ["knox", "region"]);

    // Without bounds, every matching feature (including null-geometry) is returned.
    const [unfiltered] = searchLayerFeatures([placed], "station");
    assert.equal(unfiltered.matches.length, 4);
  });

  it("supports antimeridian-crossing extents in unwrapped and RFC 7946 forms", () => {
    const pacific = layer("pacific", "Pacific", [
      {
        type: "Feature",
        id: "suva",
        properties: { name: "Harbor Suva" },
        geometry: { type: "Point", coordinates: [178.44, -18.14] },
      },
      {
        type: "Feature",
        id: "apia",
        properties: { name: "Harbor Apia" },
        geometry: { type: "Point", coordinates: [-171.76, -13.83] },
      },
      {
        type: "Feature",
        id: "london",
        properties: { name: "Harbor London" },
        geometry: { type: "Point", coordinates: [-0.12, 51.5] },
      },
    ]);

    const [unwrapped] = searchLayerFeatures([pacific], "harbor", { bounds: [170, -25, 195, -10] });
    assert.deepEqual(unwrapped.matches.map((m) => m.featureId).sort(), ["apia", "suva"]);

    const [rfc] = searchLayerFeatures([pacific], "harbor", { bounds: [170, -25, -165, -10] });
    assert.deepEqual(rfc.matches.map((m) => m.featureId).sort(), ["apia", "suva"]);
  });

  it("spatially filters GeoArrow-backed layers", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "in",
          properties: { name: "Gauge Alpha" },
          geometry: { type: "Point", coordinates: [-83.92, 35.96] },
        },
        {
          type: "Feature",
          id: "out",
          properties: { name: "Gauge Beta" },
          geometry: { type: "Point", coordinates: [-74.01, 40.71] },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc)!;
    const arrowLayer: GeoLibreLayer = {
      id: "arrow",
      name: "Arrow Gauges",
      type: "geojson",
      source: {},
      visible: true,
      opacity: 1,
      style: {},
      metadata: {},
      geoarrow: batch,
    } as GeoLibreLayer;

    const [group] = searchLayerFeatures([arrowLayer], "gauge", {
      bounds: [-84.5, 35.8, -83.5, 36.2],
    });
    assert.ok(group);
    assert.deepEqual(
      group.matches.map((m) => m.value),
      ["Gauge Alpha"],
    );
  });

  it("tests actual geometry intersection rather than bounding box alone", () => {
    const sparse = layer("sparse", "Sparse Geometries", [
      {
        type: "Feature",
        id: "mp-straddle",
        properties: { name: "Marker Straddle" },
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [-2, -2],
            [2, 2],
          ],
        },
      },
      {
        type: "Feature",
        id: "mp-inside",
        properties: { name: "Marker Inside" },
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [-2, -2],
            [0, 0],
          ],
        },
      },
      {
        type: "Feature",
        id: "line-cross",
        properties: { name: "Marker Crossing Line" },
        geometry: {
          type: "LineString",
          coordinates: [
            [-2, -2],
            [2, 2],
          ],
        },
      },
      {
        type: "Feature",
        id: "line-miss",
        properties: { name: "Marker Missing Line" },
        geometry: {
          type: "LineString",
          coordinates: [
            [-2, 1],
            [2, 2],
          ],
        },
      },
      {
        type: "Feature",
        id: "donut-hole",
        properties: { name: "Marker Donut Hole" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-5, -5],
              [5, -5],
              [5, 5],
              [-5, 5],
              [-5, -5],
            ],
            [
              [-1, -1],
              [1, -1],
              [1, 1],
              [-1, 1],
              [-1, -1],
            ],
          ],
        },
      },
    ]);

    const [group] = searchLayerFeatures([sparse], "marker", {
      bounds: [-0.1, -0.1, 0.1, 0.1],
    });
    assert.ok(group);
    assert.deepEqual(group.matches.map((m) => m.featureId).sort(), ["line-cross", "mp-inside"]);
  });

  it("skips malformed inline geometries with non-array coordinates without throwing", () => {
    const malformed = layer("bad", "Malformed", [
      {
        type: "Feature",
        id: "bad-mp",
        properties: { name: "Beacon Bad MultiPoint" },
        geometry: { type: "MultiPoint", coordinates: 5 } as unknown as Geometry,
      },
      {
        type: "Feature",
        id: "bad-poly",
        properties: { name: "Beacon Bad Polygon" },
        geometry: { type: "Polygon", coordinates: [5] } as unknown as Geometry,
      },
      {
        type: "Feature",
        id: "bad-gc",
        properties: { name: "Beacon Bad Collection" },
        geometry: { type: "GeometryCollection", geometries: "bad" } as unknown as Geometry,
      },
      {
        type: "Feature",
        id: "good-pt",
        properties: { name: "Beacon Good" },
        geometry: { type: "Point", coordinates: [-83.92, 35.96] },
      },
    ]);

    const [group] = searchLayerFeatures([malformed], "beacon", {
      bounds: [-84.5, 35.8, -83.5, 36.2],
    });
    assert.ok(group);
    assert.deepEqual(
      group.matches.map((m) => m.featureId),
      ["good-pt"],
    );
  });
});

describe("searchLayerFeatures — multi-layer literal priority and columnar GeoArrow", () => {
  it("scans all layers literally before fuzzy fallback so earlier layers cannot starve later parcels", () => {
    const layers = Array.from({ length: 40 }, (_, l) =>
      layer(
        `region-${l}`,
        `Region ${l}`,
        Array.from({ length: 200 }, (_, f) =>
          point(
            {
              apn:
                l === 39 && f === 199
                  ? "139-31-000"
                  : `${100 + l}-${String(Math.floor(f / 10)).padStart(2, "0")}-${String(
                      f % 10,
                    ).padStart(3, "0")}`,
              owner: `OWNER ${l}-${f} SMITH`,
              city: l % 2 === 0 ? "SIERRA VISTA" : "BISBEE",
              acres: 1.25 + f * 0.1,
            },
            `${l}_${f}`,
          ),
        ),
      ),
    );

    const groups = searchLayerFeatures(layers, "139-31-000", {
      layerBudgetMs: 40,
      totalBudgetMs: 120,
    });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].layerId, "region-39");
    assert.equal(groups[0].matches[0].featureId, "39_199");
    assert.equal(groups[0].matches[0].kind, "exact");
  });

  it("does not let fuzzy matches in earlier layers consume maxLayers ahead of a later exact match", () => {
    const fuzzyEarly = Array.from({ length: 6 }, (_, i) =>
      layer(`early-${i}`, `Early ${i}`, [point({ name: "Missisippi Basin" }, `e-${i}`)]),
    );
    const exactLate = layer("late-exact", "Late Exact", [
      point({ name: "Mississippi" }, "exact-1"),
    ]);

    const groups = searchLayerFeatures([...fuzzyEarly, exactLate], "Mississippi", {
      maxLayers: 4,
    });
    assert.equal(groups.length, 4);
    assert.equal(groups[0].layerId, "late-exact");
    assert.equal(groups[0].matches[0].kind, "exact");
    assert.equal(groups[0].matches[0].featureId, "exact-1");
  });

  it("searches columnar GeoArrow batches across string, dict-string, numeric, bool, and json columns", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "p1",
          properties: {
            apn: "104-23-005",
            city: "Bisbee",
            assessed: 250000,
            acres: -0.5,
            active: true,
            sci: 1e-7,
            mixed: { nested: true },
            hidden_col: "104-23-005",
            photo: "data:image/png;base64,MTA0LTIzLTAwNQ==",
            __geolibre_id: "104-23-005",
          },
          geometry: { type: "Point", coordinates: [-109.92, 31.44] },
        },
        {
          type: "Feature",
          id: "p2",
          properties: {
            apn: "104-23-006",
            city: "São Paulo",
            assessed: null,
            acres: 2.5,
            active: false,
            sci: 1e21,
            mixed: "json-string-hit",
            hidden_col: "secret-only",
            photo: "data:image/png;base64,AAAA",
            __geolibre_id: "internal-only",
          },
          geometry: { type: "Point", coordinates: [-46.63, -23.55] },
        },
        {
          type: "Feature",
          id: "p3",
          properties: {
            apn: "104-23-007",
            city: "Bisbee",
            assessed: 310000,
            acres: 1.75,
            active: true,
            sci: 0,
            mixed: 42,
            hidden_col: "other",
            photo: "data:image/png;base64,BBBB",
            __geolibre_id: "other-internal",
          },
          geometry: { type: "Point", coordinates: [-109.93, 31.45] },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true })!;
    assert.ok(batch.columns, "expected columnar GeoArrow attributes");
    const colLayer = layer("col-parcels", "Columnar Parcels", [], {
      geojson: undefined,
      fieldVisibility: { hidden_col: "hidden" },
      geoarrow: batch,
    });

    // String exact match + hidden/internal fields excluded
    const byApn = searchLayerFeatures([colLayer], "104-23-005");
    assert.equal(byApn[0]?.matches[0]?.featureId, "p1");
    assert.equal(byApn[0]?.matches[0]?.field, "apn");
    assert.deepEqual(searchLayerFeatures([colLayer], "secret-only"), []);
    assert.deepEqual(searchLayerFeatures([colLayer], "internal-only"), []);

    // Dictionary-encoded string (literal + diacritic-folded fuzzy pass)
    const byCity = searchLayerFeatures([colLayer], "bisbee");
    assert.equal(byCity[0]?.matches.length, 2);
    const byDiacriticCity = searchLayerFeatures([colLayer], "sao");
    assert.equal(byDiacriticCity[0]?.matches[0]?.featureId, "p2");
    assert.equal(byDiacriticCity[0]?.matches[0]?.kind, "prefix");

    // Numeric (int32, negative float64, scientific notation) and bool and json columns
    assert.equal(searchLayerFeatures([colLayer], "250000")[0]?.matches[0]?.field, "assessed");
    assert.equal(searchLayerFeatures([colLayer], "-0.5")[0]?.matches[0]?.field, "acres");
    assert.equal(searchLayerFeatures([colLayer], "e-7")[0]?.matches[0]?.field, "sci");
    assert.equal(searchLayerFeatures([colLayer], "+21")[0]?.matches[0]?.field, "sci");
    assert.equal(searchLayerFeatures([colLayer], "false")[0]?.matches[0]?.featureId, "p2");
    assert.equal(searchLayerFeatures([colLayer], "json-string-hit")[0]?.matches[0]?.field, "mixed");
  });

  it("does not let early fuzzy-only layers block a later diacritic-folded exact match", () => {
    const fuzzyEarly = Array.from({ length: 4 }, (_, i) =>
      layer(`fuzzy-${i}`, `Fuzzy ${i}`, [point({ name: "Malaca" }, `f-${i}`)]),
    );
    const foldedLate = layer("folded-exact", "Folded Exact", [
      point({ name: "Málaga" }, "malaga-1"),
    ]);

    const groups = searchLayerFeatures([...fuzzyEarly, foldedLate], "Malaga", {
      maxLayers: 4,
    });
    assert.equal(groups.length, 4);
    assert.equal(groups[0].layerId, "folded-exact");
    assert.equal(groups[0].matches[0].kind, "exact");
    assert.equal(groups[0].matches[0].featureId, "malaga-1");
  });

  it("classifies dict-string columnar entries lazily within maxFeaturesPerLayer", () => {
    // 2,500 features with 1,101 unique dictionary entries (< 50% -> dict-string,
    // and > DICT_ARRAY_CACHE_LIMIT so the sparse map cache path is exercised).
    const features: Feature[] = Array.from({ length: 2500 }, (_, i) => ({
      type: "Feature",
      id: `d-${i}`,
      properties: {
        tag: i === 0 ? "TargetTag" : `Category-${i % 1100}`,
      },
      geometry: { type: "Point", coordinates: [0, 0] },
    }));
    const batch = featureCollectionToGeoArrow(
      { type: "FeatureCollection", features },
      { columnar: true },
    )!;
    const col = batch.columns?.columns[0];
    assert.ok(col && col.kind === "dict-string", "expected dict-string column");

    // Track which dictionary indices are actually touched during the scan.
    const touched = new Set<number>();
    const trackedBatch = {
      ...batch,
      columns: {
        names: batch.columns!.names,
        columns: [
          {
            ...col,
            dictionary: new Proxy(col.dictionary, {
              get(target, prop, receiver) {
                if (typeof prop === "string" && /^\d+$/.test(prop)) {
                  touched.add(Number(prop));
                }
                return Reflect.get(target, prop, receiver);
              },
            }),
          },
        ],
      },
    };
    const dictLayer = layer("dict-large", "Dict Large", [], {
      geojson: undefined,
      geoarrow: trackedBatch,
    });

    // maxFeaturesPerLayer: 1 must only inspect row 0's dictionary code, not all 1,101 entries.
    const hitFirst = searchLayerFeatures([dictLayer], "TargetTag", {
      maxFeaturesPerLayer: 1,
    });
    assert.equal(hitFirst[0]?.matches[0]?.featureId, "d-0");
    assert.equal(hitFirst[0]?.truncated, true);
    assert.equal(touched.size, 1);

    touched.clear();
    const missLater = searchLayerFeatures([dictLayer], "Category-500", {
      maxFeaturesPerLayer: 1,
    });
    assert.deepEqual(missLater, []);
    assert.equal(touched.size, 1);
  });
});
