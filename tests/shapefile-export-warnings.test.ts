import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import i18next from "i18next";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import type { FeatureCollection, Geometry } from "geojson";

// vector-export.ts statically pulls in tauri-io -> shpjs, whose bundle reads the
// browser `self` global at module-eval time; shim it before the dynamic import.
(globalThis as { self?: unknown }).self ??= globalThis;

const i18n = i18next.createInstance();
let shapefileFieldWarnings: (geojson: FeatureCollection<Geometry | null>) => string[];

function fc(properties: Record<string, unknown>[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: properties.map((props) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [0, 0] },
      properties: props,
    })),
  };
}

describe("shapefileFieldWarnings", () => {
  before(async () => {
    await i18n.init({
      lng: "en",
      resources: { en: { translation: en } },
      interpolation: { escapeValue: false },
    });
    const vectorExport = await import("../apps/geolibre-desktop/src/lib/vector-export");
    shapefileFieldWarnings = (geojson) => vectorExport.shapefileFieldWarnings(geojson, i18n.t);
  });

  it("returns no warnings when every field name is Shapefile-safe", () => {
    assert.deepEqual(shapefileFieldWarnings(fc([{ name: "a", id: 1, value: 2 }])), []);
  });

  it("warns about field names longer than 10 characters", () => {
    const warnings = shapefileFieldWarnings(fc([{ population_total: 1, name: "x" }]));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /truncates field names to 10 characters/);
    assert.match(warnings[0], /population_total/);
  });

  it("warns when truncation collapses distinct fields into one name", () => {
    const warnings = shapefileFieldWarnings(
      fc([{ measurement_value_a: 1, measurement_value_b: 2 }]),
    );
    // Both names are long (truncation) and collide on the first 10 chars.
    assert.equal(warnings.length, 2);
    assert.match(warnings[1], /duplicate field names/);
    assert.match(warnings[1], /measurement_value_a, measurement_value_b/);
  });

  it("collects field names across features with differing properties", () => {
    const warnings = shapefileFieldWarnings(fc([{ short: 1 }, { another_long_field: 2 }]));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /another_long_field/);
  });

  it("detects collisions caused by non-alphanumeric normalization", () => {
    // "my-field-x" and "my_field_x" both normalize to "my_field_x".
    const warnings = shapefileFieldWarnings(fc([{ "my-field-x": 1, my_field_x: 2 }]));
    assert.ok(warnings.some((w) => /duplicate field names/.test(w)));
  });

  it("tells the names that the writer gives to non-ASCII fields", () => {
    const warnings = shapefileFieldWarnings(
      fc([{ порода: "Дуб", состояние_дерева: "ok", größe: "XL", field: "north" }]),
    );
    assert.deepEqual(warnings, [
      "Shapefile field names are ASCII only, so these are renamed: " +
        "порода → field1, состояние_дерева → field2, größe → gr__e.",
    ]);
  });

  it("warns when geometry families are mixed (extra families dropped)", () => {
    const warnings = shapefileFieldWarnings({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: {},
        },
        {
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
          properties: {},
        },
      ],
    });
    assert.deepEqual(warnings, [
      "1 feature will be written without geometry: this Shapefile holds points, " +
        "and it cannot mix geometry types.",
    ]);
  });

  for (const [type, noun, coordinates] of [
    [
      "LineString",
      "lines",
      [
        [0, 0],
        [1, 1],
      ],
    ],
    [
      "Polygon",
      "polygons",
      [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    ],
  ] as const) {
    it(`says that a Shapefile of ${noun} cannot hold points`, () => {
      const feature = (geometry: object) => ({ type: "Feature", geometry, properties: {} });
      const point = feature({ type: "Point", coordinates: [0, 0] });
      const own = feature({ type, coordinates });
      const lost = (count: number) =>
        shapefileFieldWarnings({
          type: "FeatureCollection",
          features: [own, own, own, ...Array(count).fill(point)],
        } as Parameters<typeof shapefileFieldWarnings>[0]);
      assert.match(lost(1)[0], new RegExp(`^1 feature will .* holds ${noun}, `));
      assert.match(lost(2)[0], new RegExp(`^2 features will .* holds ${noun}, `));
    });
  }

  it("does not warn about null geometries in a single-family layer", () => {
    const warnings = shapefileFieldWarnings({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: {},
        },
        { type: "Feature", geometry: null, properties: {} },
      ],
    });
    assert.deepEqual(warnings, []);
  });

  it("is translated", () => {
    const keys: string[] = [];
    const t = ((key: string) => keys.push(key)) as unknown as Parameters<
      typeof import("../apps/geolibre-desktop/src/lib/vector-export").shapefileFieldWarnings
    >[1];
    return import("../apps/geolibre-desktop/src/lib/vector-export").then((vectorExport) => {
      vectorExport.shapefileFieldWarnings(fc([{ measurement_a1: 1, measurement_a2: 2, ß: 3 }]), t);
      assert.deepEqual(keys, [
        "vectorExport.shapefileTruncated",
        "vectorExport.shapefileCollisions",
        "vectorExport.shapefileRenamed",
      ]);
    });
  });
});
