import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  damerauLevenshtein,
  haversineKm,
  normalizeSearchText,
  passesFuzzyPrefilter,
  prepareFuzzyQuery,
  rankFuzzyItems,
  scoreFuzzyText,
  scoreSpatialFuzzy,
  type GeoLibreLayer,
  type LayerGroup,
} from "@geolibre/core";
import {
  matchesAttributeQuickFilter,
  prepareAttributeFilter,
} from "../apps/geolibre-desktop/src/lib/attribute-filter";
import { searchLayerFeatures } from "../apps/geolibre-desktop/src/lib/feature-search";
import { searchProjectLayers } from "../apps/geolibre-desktop/src/lib/layer-search";
import {
  paletteFeatureResults,
  refineFeatureResults,
} from "../apps/geolibre-desktop/src/lib/palette-search";

function makeGeoJsonLayer(
  id: string,
  name: string,
  features: GeoJSON.Feature[],
  extra: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    visible: true,
    opacity: 1,
    geojson: { type: "FeatureCollection", features },
    ...extra,
  } as GeoLibreLayer;
}

describe("normalizeSearchText & Unicode fuzzy matching", () => {
  it("normalizes diacritics and preserves non-Latin Unicode scripts idempotently", () => {
    assert.equal(normalizeSearchText("São Paulo"), "sao paulo");
    assert.equal(normalizeSearchText("Zürich"), "zurich");
    assert.equal(normalizeSearchText("北京"), "北京");
    assert.equal(normalizeSearchText("Москва"), "москва");
    assert.equal(normalizeSearchText("house 123  456"), "house 123 456");

    for (const sample of ["São Paulo", "北京", "house 123  456", "O'Brien's Creek", "カ'\u3099"]) {
      const once = normalizeSearchText(sample);
      assert.equal(normalizeSearchText(once), once);
    }
    assert.equal(normalizeSearchText("カ'\u3099"), "ガ");
    assert.equal(scoreFuzzyText("ガ", "カ'\u3099").kind, "exact");
  });

  it("handles multi-space text without throwing and matches CJK strings accurately", () => {
    const res = scoreFuzzyText("tower", "house 123  456");
    assert.deepEqual(res, { score: 0, kind: "none" });

    assert.deepEqual(scoreFuzzyText("北京", "北京"), { score: 100, kind: "exact" });
    const cjkPrefix = scoreFuzzyText("北京", "北京市");
    assert.equal(cjkPrefix.kind, "prefix");
    assert.ok(cjkPrefix.score > 90);

    const diacritic = scoreFuzzyText("Sao Paulo", "São Paulo");
    assert.deepEqual(diacritic, { score: 100, kind: "exact" });

    // Preserve Indic vowel signs, Thai vowel/tone marks, and Japanese dakuten.
    assert.notEqual(normalizeSearchText("कि"), normalizeSearchText("का"));
    assert.notEqual(normalizeSearchText("กิน"), normalizeSearchText("กน"));
    assert.notEqual(normalizeSearchText("ガ"), normalizeSearchText("カ"));
    assert.equal(scoreFuzzyText("कि", "का").kind, "none");
    assert.notEqual(scoreFuzzyText("กิน", "กน").kind, "exact");
    assert.equal(scoreFuzzyText("ガ", "カ").kind, "none");
    assert.equal(scoreFuzzyText("कि", "कि").kind, "exact");
    assert.equal(scoreFuzzyText("ガ", "ガ").kind, "exact");
  });

  it("matches typos with Damerau-Levenshtein while guarding numeric conflicts and long inputs", () => {
    assert.equal(damerauLevenshtein("calfornia", "california", 2), 1);
    const typo = scoreFuzzyText("missisippi", "Mississippi River Basin");
    assert.equal(typo.kind, "fuzzy");
    assert.ok(typo.score >= 80);

    // Numeric conflict guard (ASCII, folded BMP scripts, unlisted Nd scripts, whole-candidate and per-window).
    assert.deepEqual(scoreFuzzyText("Ward 1", "Ward 2"), { score: 0, kind: "none" });
    assert.deepEqual(scoreFuzzyText("Ward 1", "Ward 2 District 1"), { score: 0, kind: "none" });
    assert.deepEqual(scoreFuzzyText("Ward 1", "Ward 2 1"), { score: 0, kind: "none" });
    assert.deepEqual(scoreFuzzyText("District Ward 1", "District Ward 2a1 Survey"), {
      score: 0,
      kind: "none",
    });
    assert.equal(scoreFuzzyText("Ward 1", "Wrd 1 2").kind, "fuzzy");
    assert.deepEqual(scoreFuzzyText("वार्ड १", "वार्ड २"), { score: 0, kind: "none" });
    assert.deepEqual(scoreFuzzyText("Ward ᪃", "Ward 4"), { score: 0, kind: "none" });
    assert.equal(scoreFuzzyText("Ward 1", "Ward 1").kind, "exact");

    // Queries shorter than 3 code points do not fuzzy-edit match (exact/prefix/contains still work).
    assert.deepEqual(scoreFuzzyText("LA", "LGA"), { score: 0, kind: "none" });
    assert.deepEqual(scoreFuzzyText("ab", "axb"), { score: 0, kind: "none" });
    assert.equal(scoreFuzzyText("LA", "LA County").kind, "prefix");

    // Direct prefix type-ahead works for numeric and mixed text+number queries.
    const devanagariPrefix = scoreFuzzyText("१२३", "१२३४");
    assert.equal(devanagariPrefix.kind, "prefix");
    assert.ok(devanagariPrefix.score > 90);
    assert.equal(scoreFuzzyText("0123", "01234").kind, "prefix");
    assert.equal(scoreFuzzyText("00", "001").kind, "prefix");
    assert.equal(scoreFuzzyText("Ward 12", "Ward 123").kind, "prefix");
    assert.equal(scoreFuzzyText("Parcels 2", "Parcels 2024").kind, "prefix");

    // Long-string DP bound prevents quadratic blowup.
    assert.deepEqual(scoreFuzzyText(`${"a".repeat(80)}b`, `${"a".repeat(80)}c`), {
      score: 0,
      kind: "none",
    });

    // Numeric-query prefilter rejects digit-free ASCII candidates while keeping non-ASCII digits.
    const numericQuery = prepareFuzzyQuery("139-31-000");
    assert.equal(passesFuzzyPrefilter("SIERRA VISTA", numericQuery), false);
    assert.equal(passesFuzzyPrefilter("SINGLE FAMILY RESIDENTIAL", numericQuery), false);
    assert.equal(passesFuzzyPrefilter("139 31 000", numericQuery), true);
    const wardQuery = prepareFuzzyQuery("Ward 1");
    assert.equal(passesFuzzyPrefilter("District North", wardQuery), false);
    assert.equal(passesFuzzyPrefilter("वार्ड १", wardQuery), true);
  });

  it("supports optional spatial proximity ranking", () => {
    const dist = haversineKm(37.7749, -122.4194, 34.0522, -118.2437);
    assert.ok(dist > 540 && dist < 570);

    const near = scoreSpatialFuzzy("springfield", "Springfield", {
      biasCenter: [-89.65, 39.78],
      candidateCenter: [-89.64, 39.79],
    });
    const far = scoreSpatialFuzzy("springfield", "Springfield", {
      biasCenter: [-89.65, 39.78],
      candidateCenter: [-123.02, 44.05],
    });
    assert.ok(near.score > far.score);

    const ranked = rankFuzzyItems(
      "springfield",
      [
        { name: "Springfield, OR", center: [-123.02, 44.05] as [number, number] },
        { name: "Springfield, IL", center: [-89.64, 39.79] as [number, number] },
      ],
      (item) => item.name,
      { biasCenter: [-89.65, 39.78], getCenter: (item) => item.center },
    );
    assert.equal(ranked[0]?.item.name, "Springfield, IL");

    // Non-finite spatialWeight/scaleKm fall back cleanly instead of producing NaN.
    const nanSafe = scoreSpatialFuzzy("springfield", "Springfield", {
      biasCenter: [-89.65, 39.78],
      candidateCenter: [-89.64, 39.79],
      spatialWeight: Number.NaN,
      scaleKm: Number.NaN,
    });
    assert.ok(Number.isFinite(nanSafe.score) && nanSafe.score > 90);
  });
});

describe("matchesAttributeQuickFilter", () => {
  it("never throws on BigInt values and never matches property names", () => {
    const row = {
      population: 9007199254740993n,
      secretColumnName: "Mississippi",
      photo: "data:image/png;base64,AAAA",
      omittedMimeBlob: "data:;base64,QUFBQQ==",
      plainDataUrl: "data:,surveyblob",
      encodedParamDataUrl: "data:text/plain;name=field%20notes,percentblob",
      note: "Data: Q3 survey",
    };

    assert.equal(matchesAttributeQuickFilter("row-1", row, "nomatchxyz"), false);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "secretColumnName"), false);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "9007199254740993"), true);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "missisippi"), true);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "base64"), false);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "QUFBQQ"), false);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "surveyblob"), false);
    assert.equal(matchesAttributeQuickFilter("row-1", row, "percentblob"), false);
    // Ordinary prose beginning with "Data:" remains searchable (only RFC 2397 data URLs are skipped).
    assert.equal(matchesAttributeQuickFilter("row-1", row, "Q3 survey"), true);

    // Diacritic-folded single-token prefix must not be dropped by edit-distance length caps.
    assert.equal(matchesAttributeQuickFilter("row-2", { name: "SãoPaulo" }, "sao"), true);
    const preparedSao = prepareAttributeFilter("sao");
    assert.equal(matchesAttributeQuickFilter("row-2", { name: "SãoPaulo" }, preparedSao), true);
    assert.equal(
      matchesAttributeQuickFilter("row-1", row, prepareAttributeFilter("missisippi"), false),
      false,
    );
  });
});

describe("searchProjectLayers & fuzzy searchLayerFeatures", () => {
  it("fuzzy-searches layers by name, group, metadata tags, and field names", () => {
    const groups: LayerGroup[] = [
      { id: "g1", name: "Hydrology", visible: true, collapsed: false, opacity: 1 },
    ];
    const layers: GeoLibreLayer[] = [
      makeGeoJsonLayer("l1", "Watershed Boundaries", [], {
        groupId: "g1",
        metadata: { description: "River catchment polygons", tags: ["basin", "runoff"] },
      }),
      makeGeoJsonLayer("l2", "Parcel Cadastre", [
        {
          type: "Feature",
          properties: { owner_name: "Alice", parcel_code: "P-100" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ]),
    ];

    const byTypo = searchProjectLayers(layers, groups, "watershd");
    assert.equal(byTypo[0]?.layer.id, "l1");
    assert.equal(byTypo[0]?.groupName, "Hydrology");

    const byTag = searchProjectLayers(layers, groups, "catchment");
    assert.equal(byTag[0]?.layer.id, "l1");

    const byField = searchProjectLayers(layers, groups, "parcel_code");
    assert.equal(byField[0]?.layer.id, "l2");

    // Single-character queries with minQueryLength: 1 search the same fields as longer queries.
    const singleCharByGroup = searchProjectLayers(layers, groups, "h", {
      minQueryLength: 1,
      minScore: 60,
    });
    assert.equal(singleCharByGroup[0]?.layer.id, "l1");
  });

  it("supports fuzzy feature matching and viewBbox prioritization/restriction", () => {
    const layer = makeGeoJsonLayer("cities", "Cities", [
      {
        type: "Feature",
        id: "far",
        properties: { name: "Springfield" },
        geometry: { type: "Point", coordinates: [-123.02, 44.05] },
      },
      {
        type: "Feature",
        id: "near",
        properties: { name: "Springfield" },
        geometry: { type: "Point", coordinates: [-89.64, 39.79] },
      },
      {
        type: "Feature",
        id: "typo",
        properties: { name: "Mississippi.River.Basin" },
        geometry: { type: "Point", coordinates: [-89.5, 39.8] },
      },
      {
        type: "Feature",
        id: "diacritic",
        properties: { name: "São Paulo" },
        geometry: { type: "Point", coordinates: [-46.63, -23.55] },
      },
      {
        type: "Feature",
        id: "diacritic-single",
        properties: { name: "SãoPaulo" },
        geometry: { type: "Point", coordinates: [-46.63, -23.55] },
      },
    ]);

    const typoHits = searchLayerFeatures([layer], "missisippi");
    assert.equal(typoHits[0]?.matches[0]?.featureId, "typo");
    assert.equal(typoHits[0]?.matches[0]?.kind, "fuzzy");

    // Fuzzy pass still runs over the scanned prefix when maxFeaturesPerLayer is reached with time left.
    const cappedLayer = makeGeoJsonLayer("capped", "Capped", [
      {
        type: "Feature",
        id: "first",
        properties: { name: "Mississippi" },
        geometry: { type: "Point", coordinates: [-89.5, 39.8] },
      },
      {
        type: "Feature",
        id: "second",
        properties: { name: "Other" },
        geometry: { type: "Point", coordinates: [-89.5, 39.8] },
      },
    ]);
    const cappedFuzzy = searchLayerFeatures([cappedLayer], "missisippi", {
      maxFeaturesPerLayer: 1,
    });
    assert.equal(cappedFuzzy[0]?.matches[0]?.featureId, "first");
    assert.equal(cappedFuzzy[0]?.truncated, true);

    // Diacritic-folded prefix keeps "prefix" rank rather than demoting to "fuzzy",
    // including single-token values whose length exceeds the edit-distance cap.
    const diacriticHits = searchLayerFeatures([layer], "sao");
    assert.deepEqual(
      diacriticHits[0]?.matches.map((m) => [m.featureId, m.kind]),
      [
        ["diacritic-single", "prefix"],
        ["diacritic", "prefix"],
      ],
    );

    const viewBbox = [-90.5, 39.0, -89.0, 40.5];
    const rankedByView = searchLayerFeatures([layer], "Springfield", { viewBbox });
    assert.equal(rankedByView[0]?.matches[0]?.featureId, "near");
    assert.equal(rankedByView[0]?.matches[0]?.inView, true);

    const restricted = searchLayerFeatures([layer], "Springfield", {
      viewBbox,
      restrictToView: true,
    });
    assert.equal(restricted[0]?.matches.length, 1);
    assert.equal(restricted[0]?.matches[0]?.featureId, "near");

    // viewBbox scans remain bounded by layerBudgetMs even when out-of-view exact hits exceed maxPerLayer.
    let tick = 0;
    const budgeted = searchLayerFeatures([layer], "Springfield", {
      viewBbox,
      maxPerLayer: 1,
      layerBudgetMs: 1,
      now: () => {
        tick += 2;
        return tick;
      },
    });
    assert.equal(budgeted[0]?.truncated, true);

    // Command palette refinement preserves fuzzy and diacritic-folded matches between scans.
    const paletteOptions = {
      actions: { openLayer: () => {}, openFeature: () => {}, searchPlace: () => {} },
      labels: {
        layersGroup: "Layers",
        featuresGroup: (name: string) => name,
        placesGroup: "Places",
        searchPlace: (q: string) => q,
      },
    };
    const earlierFuzzy = paletteFeatureResults([layer], "missisipp", paletteOptions);
    assert.deepEqual(
      refineFeatureResults(earlierFuzzy, "missisippi").map((r) => r.command.title),
      ["Mississippi.River.Basin"],
    );
    const earlierDiacritic = paletteFeatureResults([layer], "sao", paletteOptions);
    assert.deepEqual(
      refineFeatureResults(earlierDiacritic, "sao p").map((r) => r.command.title),
      ["São Paulo"],
    );
  });
});
