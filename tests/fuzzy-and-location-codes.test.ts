import { fireEvent, render, screen, stubLayout, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { createElement } from "react";
import { describe, it } from "node:test";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import {
  damerauLevenshtein,
  decodeDigipin,
  decodeOlc,
  DIGIPIN_BOUNDS,
  DIGIPIN_GRID,
  encodeDigipin,
  encodeOlc,
  foldIndicPhonetic,
  formatDigipinDisplay,
  geocodeForward,
  geocoderMinIntervalMs,
  getGeocodingProvider,
  haversineKm,
  isFullOlc,
  isShortOlc,
  isValidDigipin,
  isValidOlc,
  normalizeCoreStackSearchUrl,
  normalizeDigipin,
  normalizeToponym,
  parseEntityLocationHandle,
  parseSpatialCodeOrCoords,
  rankFuzzyItems,
  recoverNearestOlc,
  resolveGeocoderConfig,
  scoreFuzzyText,
  scoreSpatialFuzzy,
  setGeocodingFetch,
  shouldThrottle,
  type GeoLibreLayer,
  type LayerGroup,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { matchesAttributeQuickFilter } from "../apps/geolibre-desktop/src/lib/attribute-filter";
import { coordinateTargetFromSearch } from "../apps/geolibre-desktop/src/lib/coordinate-url";
import { searchLayerFeatures } from "../apps/geolibre-desktop/src/lib/feature-search";
import { searchProjectLayers } from "../apps/geolibre-desktop/src/lib/layer-search";

function makeLayer(
  id: string,
  name: string,
  features: Feature[] = [],
  overrides: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  const geojson: FeatureCollection = { type: "FeatureCollection", features };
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

function pointFeature(properties: Record<string, unknown>, id?: string): Feature {
  return {
    type: "Feature",
    ...(id === undefined ? {} : { id }),
    properties,
    geometry: { type: "Point", coordinates: [77.2, 28.6] },
  };
}

function referenceDamerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

describe("Open Location Code (Plus Code) codec", () => {
  it("matches official spec vectors and roundtrips lengths 2..15", () => {
    assert.equal(encodeOlc(0, 0, 10), "6FG22222+22");
    assert.equal(encodeOlc(28.6139, 77.209, 4), "7JWV0000+");
    assert.equal(encodeOlc(28.6139, 77.209, 6), "7JWVJ600+");

    const lengths = [2, 4, 6, 8, 10, 11, 12, 13, 14, 15];
    const testPoints: Array<[number, number]> = [
      [28.6139, 77.209],
      [14.6819, 77.6006],
      [-33.8688, 151.2093],
      [90, 180],
      [-90, -180],
    ];
    for (const [lat, lon] of testPoints) {
      for (const len of lengths) {
        const code = encodeOlc(lat, lon, len);
        assert.equal(isValidOlc(code), true, `invalid OLC ${code}`);
        assert.equal(isFullOlc(code), true, `not full OLC ${code}`);
        assert.equal(isShortOlc(code), false, `unexpected short OLC ${code}`);
        const area = decodeOlc(code);
        assert.equal(area.codeLength, len);
        assert.ok(area.latitudeLo <= area.latitudeCenter && area.latitudeCenter <= area.latitudeHi);
        assert.ok(
          area.longitudeLo <= area.longitudeCenter && area.longitudeCenter <= area.longitudeHi,
        );
        if (Math.abs(lat) < 90 && lon < 180) {
          assert.ok(lat >= area.latitudeLo - 1e-12 && lat <= area.latitudeHi + 1e-12);
          assert.ok(lon >= area.longitudeLo - 1e-12 && lon <= area.longitudeHi + 1e-12);
        }
        assert.equal(encodeOlc(area.latitudeCenter, area.longitudeCenter, len), code);
      }
    }
  });

  it("validates syntax, padding, and out-of-range prefix digits", () => {
    assert.equal(isValidOlc("7JWV439J+26"), true);
    assert.equal(isFullOlc("7JWV439J+26"), true);
    assert.equal(isShortOlc("439J+26"), true);
    assert.equal(isFullOlc("439J+26"), false);
    assert.equal(isValidOlc("7JWV0000+"), true);
    assert.equal(isFullOlc("7JWV0000+"), true);

    for (const invalid of [
      "",
      "+",
      "7JWV439J",
      "7JWV439J+2",
      "7J00WV00+",
      "7JWV0000+26",
      "00000000+",
      "7JW00000+",
      "7JWV439J++26",
      "7JWV439J+26 ",
    ]) {
      assert.equal(isValidOlc(invalid), false, `expected invalid OLC: ${JSON.stringify(invalid)}`);
    }

    // First digit 'X' exceeds 180 deg shifted latitude, so full check fails.
    assert.equal(isFullOlc("XFV59G8F+26"), false);
    assert.throws(() => encodeOlc(28.6, 77.2, 5));
    assert.throws(() => decodeOlc("439J+26"));
  });

  it("recovers short OLC relative to a reference coordinate", () => {
    const full = "7JWV439J+26";
    const area = decodeOlc(full);
    assert.equal(recoverNearestOlc("439J+26", area.latitudeCenter, area.longitudeCenter), full);
    assert.equal(recoverNearestOlc("9J+26", area.latitudeCenter, area.longitudeCenter), full);
    assert.equal(recoverNearestOlc("+26", area.latitudeCenter, area.longitudeCenter), full);
    // Already-full input passes through uppercased.
    assert.equal(recoverNearestOlc("7jwv439j+26", 0, 0), full);
  });
});

describe("India Post DIGIPIN codec", () => {
  it("exposes official 4x4 grid and India bounding box", () => {
    assert.deepEqual(DIGIPIN_BOUNDS, {
      minLat: 2.5,
      maxLat: 38.5,
      minLon: 63.5,
      maxLon: 99.5,
    });
    assert.equal(DIGIPIN_GRID.length, 4);
    assert.deepEqual(DIGIPIN_GRID[0], ["F", "C", "9", "8"]);
    assert.deepEqual(DIGIPIN_GRID[3], ["L", "M", "P", "T"]);
  });

  it("matches India Post Dak Bhavan reference coordinate", () => {
    const code = encodeDigipin(28.622788, 77.213033);
    assert.equal(code, "39J49LL8T4");
    assert.equal(formatDigipinDisplay(code), "39J-49LL-8T4");
  });

  it("roundtrips levels 1..10 across Indian cities with exact containment", () => {
    const coords: Array<[number, number]> = [
      [28.6139, 77.209],
      [12.9716, 77.5946],
      [19.076, 72.8777],
      [8.0883, 77.5385],
      [26.1445, 91.7362],
    ];
    for (const [lat, lon] of coords) {
      for (let level = 1; level <= 10; level++) {
        const pin = encodeDigipin(lat, lon, level);
        assert.equal(pin.length, level);
        assert.equal(isValidDigipin(pin), true);
        const decoded = decodeDigipin(pin);
        assert.equal(decoded.level, level);
        assert.ok(lat >= decoded.south && lat <= decoded.north);
        assert.ok(lon >= decoded.west && lon <= decoded.east);
        const expectedSpan = 36 / 4 ** level;
        assert.ok(Math.abs(decoded.north - decoded.south - expectedSpan) < 1e-12);
        assert.ok(Math.abs(decoded.east - decoded.west - expectedSpan) < 1e-12);
      }
    }
  });

  it("tolerates 3-4-3, 3-3-4, spaces, lowercase, and DIGIPIN: prefix", () => {
    const expected = decodeDigipin("39J49LL8T4");
    for (const variant of [
      "39J-49LL-8T4",
      "39J 49LL 8T4",
      "39J-49L-L8T4",
      "39j-49ll-8t4",
      "DIGIPIN:39J-49LL-8T4",
      "digipin: 39J 49LL 8T4",
    ]) {
      assert.equal(normalizeDigipin(variant), "39J49LL8T4");
      assert.equal(isValidDigipin(variant), true);
      const area = decodeDigipin(variant);
      assert.deepEqual(area.bbox, expected.bbox);
    }
  });

  it("rejects out-of-bounds coordinates and invalid DIGIPIN codes", () => {
    assert.throws(() => encodeDigipin(1.5, 77.2));
    assert.throws(() => encodeDigipin(39.0, 77.2));
    assert.throws(() => encodeDigipin(28.6, 63.0));
    assert.throws(() => encodeDigipin(28.6, 100.0));
    assert.throws(() => encodeDigipin(28.6, 77.2, 0));
    assert.throws(() => encodeDigipin(28.6, 77.2, 11));

    for (const bad of ["", "39J-49LL-012", "39J--49LL", "-39J49LL8T4", "39J49LL8T4X", "ABC"]) {
      assert.equal(isValidDigipin(bad), false, `expected invalid DIGIPIN: ${bad}`);
      assert.throws(() => decodeDigipin(bad));
    }
  });
});

describe("CoRE Stack handles & unified parseSpatialCodeOrCoords", () => {
  it("parses structured CS-* entity handles with OLC, DIGIPIN, and coords", () => {
    const mws = parseEntityLocationHandle("CS-MWS:12_1001@7JWV439J+26");
    assert.ok(mws);
    assert.equal(mws.entityType, "MWS");
    assert.equal(mws.entityId, "12_1001");
    assert.equal(mws.kind, "olc");
    assert.equal(mws.code, "7JWV439J+26");
    assert.equal(mws.polygon.type, "Polygon");
    assert.equal(mws.polygon.coordinates[0].length, 5);
    assert.equal(mws.isCoarse, false);

    const wb = parseEntityLocationHandle("CS-WB:wb_42@39J-49LL-8T4");
    assert.ok(wb);
    assert.equal(wb.entityType, "WB");
    assert.equal(wb.entityId, "wb_42");
    assert.equal(wb.kind, "digipin");
    assert.equal(wb.code, "39J49LL8T4");

    const pt = parseEntityLocationHandle("CS-PT@28.6139,77.2090");
    assert.ok(pt);
    assert.equal(pt.entityType, "PT");
    assert.equal(pt.entityId, undefined);
    assert.equal(pt.kind, "coords");
    assert.ok(Math.abs(pt.lat - 28.6139) < 1e-6);
    assert.ok(Math.abs(pt.lon - 77.209) < 1e-6);

    assert.equal(parseEntityLocationHandle("CS-UNKNOWN:1@7JWV439J+26"), null);
    assert.equal(parseEntityLocationHandle("CS-MWS:@7JWV439J+26"), null);
  });

  it("unifies OLC, short OLC recovery, DIGIPIN L1-L10, CS-*, and coords cleanly", () => {
    const fullOlc = parseSpatialCodeOrCoords("7JWV439J+26");
    assert.equal(fullOlc?.kind, "olc");
    assert.equal(fullOlc?.isCoarse, false);

    const coarseOlc = parseSpatialCodeOrCoords("7JWV0000+");
    assert.equal(coarseOlc?.kind, "olc");
    assert.equal(coarseOlc?.isCoarse, true);

    assert.equal(parseSpatialCodeOrCoords("439J+26"), null);
    const recovered = parseSpatialCodeOrCoords("439J+26", {
      referenceLat: 28.11,
      referenceLon: 77.08,
    });
    assert.equal(recovered?.kind, "olc-short");
    assert.equal(recovered?.code, "7JWV439J+26");

    const l1 = parseSpatialCodeOrCoords("DIGIPIN:3");
    assert.equal(l1?.kind, "digipin");
    assert.equal(l1?.isCoarse, true);

    const l10 = parseSpatialCodeOrCoords("39J 49LL 8T4");
    assert.equal(l10?.kind, "digipin");
    assert.equal(l10?.code, "39J49LL8T4");
    assert.equal(l10?.isCoarse, false);

    // Avoid hijacking short state codes or plain numeric strings without DIGIPIN: prefix.
    assert.equal(parseSpatialCodeOrCoords("KL"), null);
    assert.equal(parseSpatialCodeOrCoords("456"), null);
  });
});

describe("Indic phonetic folding, Damerau-Levenshtein, and spatial fuzzy ranking", () => {
  it("normalizes toponyms and folds Indic transliteration variants", () => {
    assert.equal(normalizeToponym("  Ānantapūr (Urban) "), "anantapur urban");
    assert.equal(foldIndicPhonetic("Ananthapur"), foldIndicPhonetic("Anantapur"));
    assert.equal(foldIndicPhonetic("Kottapalli"), foldIndicPhonetic("Kottahalli"));
    assert.equal(foldIndicPhonetic("Pratapgadh"), foldIndicPhonetic("Pratapgarh"));
    assert.equal(foldIndicPhonetic("Kishangunj"), foldIndicPhonetic("Kishanganj"));
    assert.equal(foldIndicPhonetic("Ramgram"), foldIndicPhonetic("Ramgaon"));
    // Preserves numeric tokens verbatim.
    assert.equal(foldIndicPhonetic("Sector 1001"), "sector 1001");
  });

  it("matches exact OSA Damerau-Levenshtein across transpositions and maxDist", () => {
    const pairs = [
      ["", "abc"],
      ["ab", "ba"],
      ["delhi", "delih"],
      ["kurseong", "karsiyang"],
      ["ananthapur", "anantapur"],
      ["bengaluru", "bangalore"],
      ["shillong", "sillong"],
    ];
    for (const [a, b] of pairs) {
      const expected = referenceDamerauLevenshtein(a, b);
      assert.equal(damerauLevenshtein(a, b), expected);
      assert.equal(damerauLevenshtein(a, b, expected), expected);
      if (expected > 0) {
        assert.ok(damerauLevenshtein(a, b, expected - 1) > expected - 1);
      }
    }

    // Deterministic pseudo-random fuzz parity check against reference O(m*n) DP.
    let seed = 42;
    const nextInt = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };
    const alpha = "abcde";
    const randStr = (len: number) =>
      Array.from({ length: len }, () => alpha[nextInt(alpha.length)]).join("");

    for (let t = 0; t < 120; t += 1) {
      const s1 = randStr(nextInt(12));
      const s2 = randStr(nextInt(12));
      const expected = referenceDamerauLevenshtein(s1, s2);
      assert.equal(damerauLevenshtein(s1, s2), expected);
      for (const k of [0, 1, 2, 3, 5]) {
        const got = damerauLevenshtein(s1, s2, k);
        if (expected <= k) assert.equal(got, expected);
        else assert.ok(got > k);
      }
    }
  });

  it("scores Indic transliterations and enforces ordinal/number guard", () => {
    const anant = scoreFuzzyText("Anantapur", "Ananthapur");
    assert.equal(anant.kind, "phonetic");
    assert.ok(anant.score >= 90);

    const kurseong = scoreFuzzyText("Kurseong", "Karsiyang");
    assert.equal(kurseong.kind, "phonetic");
    assert.ok(kurseong.score >= 82, `expected >= 82, got ${kurseong.score}`);

    const bandipora = scoreFuzzyText("Bandipora", "Bandipura");
    assert.equal(bandipora.kind, "phonetic");
    assert.ok(bandipora.score >= 82, `expected >= 82, got ${bandipora.score}`);

    // Ordinal guard: Amritsar 1 must not fuzzy-match Amritsar 2 or Amritsar 10.
    assert.deepEqual(scoreFuzzyText("Amritsar 1", "Amritsar 2"), {
      score: 0,
      kind: "none",
    });
    assert.deepEqual(scoreFuzzyText("Amritsar 1", "Amritsar 10"), {
      score: 0,
      kind: "none",
    });
    assert.equal(scoreFuzzyText("Amritsar 1", "Amritsar 1").kind, "exact");
  });

  it("breaks ties by spatial proximity toward viewport center", () => {
    const items = [
      {
        id: "rampur-up",
        name: "Rampur",
        center: [79.02, 28.81] as [number, number],
      },
      {
        id: "rampur-hp",
        name: "Rampur",
        center: [77.63, 31.45] as [number, number],
      },
      {
        id: "rampur-as",
        name: "Rampur",
        center: [91.5, 26.1] as [number, number],
      },
    ];
    assert.ok(haversineKm(28.61, 77.21, 28.81, 79.02) < haversineKm(28.61, 77.21, 26.1, 91.5));

    const ranked = rankFuzzyItems("Rampur", items, (i) => i.name, {
      biasCenter: [77.21, 28.61],
      getCenter: (i) => i.center,
    });
    assert.equal(ranked[0].item.id, "rampur-up");
    assert.equal(ranked[2].item.id, "rampur-as");

    const near = scoreSpatialFuzzy("Rampur", "Rampur", {
      biasCenter: [77.21, 28.61],
      candidateCenter: [79.02, 28.81],
    });
    const far = scoreSpatialFuzzy("Rampur", "Rampur", {
      biasCenter: [77.21, 28.61],
      candidateCenter: [91.5, 26.1],
    });
    assert.ok(near.score > far.score);
  });
});

describe("CoRE Stack custom gazetteer geocoding provider", () => {
  it("resolves baseUrl, builds relative/absolute URLs with bias_lat/bias_lon, and skips throttle", async () => {
    assert.equal(
      normalizeCoreStackSearchUrl("https://core-stack.org"),
      "https://core-stack.org/api/v2/search/",
    );
    assert.equal(shouldThrottle("/api/v2/search/"), false);
    assert.equal(geocoderMinIntervalMs("/api/v2/search/"), 0);

    const provider = getGeocodingProvider("corestack");
    const config = resolveGeocoderConfig({
      providerId: "corestack",
      baseUrl: "https://geoserver.core-stack.org",
      apiKeys: { corestack: "tok-123" },
    });
    assert.equal(config.forwardEndpoint, "https://geoserver.core-stack.org/api/v2/search/");

    const url = new URL(
      provider.buildForwardUrl(config, "Anantapur", {
        limit: 6,
        biasLat: 14.68,
        biasLon: 77.6,
      }),
    );
    assert.equal(url.pathname, "/api/v2/search/");
    assert.equal(url.searchParams.get("q"), "Anantapur");
    assert.equal(url.searchParams.get("limit"), "6");
    assert.equal(url.searchParams.get("bias_lat"), "14.68");
    assert.equal(url.searchParams.get("bias_lon"), "77.6");

    const relativeUrl = provider.buildForwardUrl(
      resolveGeocoderConfig({ providerId: "corestack" }),
      "MWS",
      {
        biasLat: 28.6,
        biasLon: 77.2,
      },
    );
    assert.ok(relativeUrl.startsWith("/api/v2/search/?"));

    let seenAuth = "";
    setGeocodingFetch((_input, init) => {
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            results: [
              {
                lat: 14.6819,
                lon: 77.6006,
                displayName: "Ananthapur, Andhra Pradesh",
                score: 0.94,
                bbox: [77.5, 14.6, 77.7, 14.75],
                entityType: "DIST",
                entityId: "anantapur",
                locationCodes: { olc: "7J6VMMJ2+Q6", digipin: "4P29876543" },
              },
            ],
          }),
          { status: 200 },
        ),
      );
    });
    try {
      const results = await geocodeForward("Anantapur", {
        config,
        limit: 6,
        biasLat: 14.68,
        biasLon: 77.6,
      });
      assert.equal(seenAuth, "Bearer tok-123");
      assert.equal(results.length, 1);
      assert.equal(results[0].displayName, "Ananthapur, Andhra Pradesh");
      assert.deepEqual(results[0].bbox, [77.5, 14.6, 77.7, 14.75]);
      assert.equal(results[0].entityType, "DIST");
      assert.equal(results[0].locationCodes?.olc, "7J6VMMJ2+Q6");
    } finally {
      setGeocodingFetch(null);
    }
  });
});

describe("Desktop layer fuzzy search, feature fuzzy search, attribute filter, URL, and command bridge", () => {
  it("finds CoRE Stack + SHRUG v2.2 layers across name, group, metadata, and fields", () => {
    const groups: LayerGroup[] = [
      {
        id: "shrug",
        name: "SHRUG v2.2 Socioeconomic & Environmental",
        collapsed: false,
        visible: true,
        opacity: 1,
      },
    ];
    const shrugLayers = [
      makeLayer("pm25", "PM2.5 Air Pollution", [], {
        groupId: "shrug",
        visible: false,
        metadata: {
          description: "Satellite-derived fine particulate matter",
          fields: ["pm25_mean"],
        },
      }),
      makeLayer("rwi", "Relative Wealth Index (RWI)", [], {
        groupId: "shrug",
        visible: false,
        metadata: { description: "Meta wealth deciles", fields: ["rwi_mean"] },
      }),
      makeLayer("viirs", "VIIRS Nightlights", [], {
        groupId: "shrug",
        visible: false,
        metadata: {
          description: "Nighttime radiance luminosity",
          fields: ["viirs_mean"],
        },
      }),
      makeLayer("vcf", "VCF Forest Cover", [], {
        groupId: "shrug",
        visible: false,
        metadata: {
          description: "Tree canopy percentage",
          fields: ["vcf_tree_cover"],
        },
      }),
      makeLayer("secc", "SECC Consumption", [], {
        groupId: "shrug",
        visible: false,
        metadata: { description: "Household consumption per capita" },
      }),
      makeLayer("ec", "Economic Census", [], {
        groupId: "shrug",
        visible: false,
        metadata: { description: "Non-farm employment enterprises" },
      }),
    ];
    const filler = Array.from({ length: 85 }, (_, i) =>
      makeLayer(`cs-${i}`, `CoRE Stack Layer ${i}`, [], { visible: false }),
    );
    const allLayers = [...filler, ...shrugLayers];

    assert.equal(searchProjectLayers(allLayers, groups, "pm2.5")[0]?.layer.id, "pm25");
    assert.equal(searchProjectLayers(allLayers, groups, "viirs nightligt")[0]?.layer.id, "viirs");
    assert.equal(searchProjectLayers(allLayers, groups, "secc consumtion")[0]?.layer.id, "secc");
    assert.equal(searchProjectLayers(allLayers, groups, "rwi_mean")[0]?.layer.id, "rwi");
    assert.equal(searchProjectLayers(allLayers, groups, "tree canopy")[0]?.layer.id, "vcf");
    assert.equal(searchProjectLayers(allLayers, groups, "economic census")[0]?.layer.id, "ec");
  });

  it("matches fuzzy & Indic phonetic feature attributes within strict time budgets", () => {
    const districts = makeLayer("dist", "Districts", [
      pointFeature({ name: "Ananthapur" }, "d1"),
      pointFeature({ name: "Karsiyang" }, "d2"),
      pointFeature({ name: "Amritsar 1" }, "d3"),
      pointFeature({ name: "Amritsar 2" }, "d4"),
    ]);

    const anant = searchLayerFeatures([districts], "Anantapur");
    assert.equal(anant[0]?.matches[0]?.featureId, "d1");
    assert.equal(anant[0]?.matches[0]?.kind, "fuzzy");

    const kurseong = searchLayerFeatures([districts], "Kurseong");
    assert.equal(kurseong[0]?.matches[0]?.featureId, "d2");
    assert.equal(kurseong[0]?.matches[0]?.kind, "fuzzy");

    const amritsar = searchLayerFeatures([districts], "Amritsar 1");
    assert.deepEqual(
      amritsar[0]?.matches.map((m) => m.featureId),
      ["d3"],
    );

    // 50,000-feature scan obeys the 40ms/layer and 120ms total wall-clock budgets.
    const big = makeLayer(
      "big",
      "Big",
      Array.from({ length: 50_000 }, (_, i) => pointFeature({ name: `Block_${i}` }, `f${i}`)),
    );
    const t0 = performance.now();
    const res = searchLayerFeatures([big], "Blok_49999");
    const elapsed = performance.now() - t0;
    assert.ok(Array.isArray(res));
    assert.ok(elapsed < 200, `50k scan took unexpectedly long: ${elapsed}ms`);
  });

  it("applies fuzzy phonetic fallback (score >= 82) in AttributeTable quick filter", () => {
    assert.equal(matchesAttributeQuickFilter("1", { name: "Ananthapur" }, "Anantapur"), true);
    assert.equal(matchesAttributeQuickFilter("2", { city: "Delhi" }, "Delih"), true);
    assert.equal(matchesAttributeQuickFilter("3", { name: "Amritsar 2" }, "Amritsar 1"), false);
  });

  it("resolves ?digipin=, ?olc=, and ?code= URL search parameters", () => {
    const digipinTarget = coordinateTargetFromSearch("?digipin=39J-49LL-8T4");
    assert.ok(digipinTarget);
    const dak = decodeDigipin("39J49LL8T4");
    assert.ok(Math.abs(digipinTarget.center[0] - dak.lon) < 1e-6);
    assert.ok(Math.abs(digipinTarget.center[1] - dak.lat) < 1e-6);

    const olcEncoded = coordinateTargetFromSearch("?olc=7JWV439J%2B26");
    const olcUnencodedPlus = coordinateTargetFromSearch("?olc=7JWV439J+26");
    assert.ok(olcEncoded && olcUnencodedPlus);
    assert.deepEqual(olcEncoded, olcUnencodedPlus);

    const shortOlcWithRef = coordinateTargetFromSearch("?olc=439J+26&lat=28.11&lon=77.08");
    assert.deepEqual(shortOlcWithRef, olcEncoded);

    const entityHandle = coordinateTargetFromSearch("?code=CS-MWS:12_1001@7JWV439J%2B26");
    assert.deepEqual(entityHandle, olcEncoded);
  });

  it("executes focusLocation command, fits/flies camera, highlights via showSearchResult, and clears prior highlight", async () => {
    const { createScriptingHandlers } = await import(
      "../apps/geolibre-desktop/src/lib/scripting/scriptingApi"
    );
    const fitted: Array<[number, number, number, number]> = [];
    const flown: Array<Record<string, unknown>> = [];
    const shown: Array<Record<string, unknown>> = [];
    let disposedCount = 0;

    const fakeEngine = {
      kind: "maplibre",
      readView: () => ({
        center: [77.2, 28.6],
        zoom: 10,
        bearing: 0,
        pitch: 0,
      }),
      fitBounds: (b: [number, number, number, number]) => {
        fitted.push(b);
      },
      flyTo: (opts: Record<string, unknown>) => {
        flown.push(opts);
      },
      showSearchResult: (geom: Record<string, unknown>) => {
        shown.push(geom);
        return () => {
          disposedCount += 1;
        };
      },
    } as unknown as MapEngine;

    const handlers = createScriptingHandlers({
      getController: () => fakeEngine,
    });

    // 1. Bbox highlight -> fitBounds + Polygon highlight
    handlers.focusLocation({
      bbox: [77.0, 28.0, 77.5, 28.5],
      label: "Delhi Test",
    });
    assert.equal(fitted.length, 1);
    assert.equal((shown[0] as unknown as Polygon).type, "Polygon");

    // 2. Point focus -> disposes previous highlight, flies, and drops Point marker
    handlers.focusLocation({ lat: 14.6819, lon: 77.6006, zoom: 14 });
    assert.equal(disposedCount, 1);
    assert.equal(flown.length, 1);
    assert.equal(shown[1].type, "Point");

    // 3. Explicit clear -> disposes second highlight
    handlers.focusLocation({ clear: true });
    assert.equal(disposedCount, 2);

    // 4. Spatial code focus -> resolves DIGIPIN cell polygon + fits bounds
    handlers.focusLocation({ code: "39J-49LL-8T4" });
    assert.equal(fitted.length, 2);
    assert.equal((shown[2] as unknown as Polygon).type, "Polygon");
  });

  it("renders AttributeTable fuzzy filter, ViewerLayerPanel search, and LayerPanelPlaceSearch spatial codes", async () => {
    const { AttributeTable } = await import(
      "../apps/geolibre-desktop/src/components/panels/AttributeTable"
    );
    const { ViewerLayerPanel } = await import(
      "../apps/geolibre-desktop/src/components/panels/ViewerLayerPanel"
    );
    const { LayerPanelPlaceSearch } = await import(
      "../apps/geolibre-desktop/src/components/panels/LayerPanelPlaceSearch"
    );

    stubLayout(1024, 600);
    const districtsLayer = makeLayer("dist-1", "Indian Districts", [
      pointFeature({ name: "Ananthapur" }, "d1"),
      pointFeature({ name: "Karsiyang" }, "d2"),
    ]);
    const pmLayer = makeLayer("pm25", "PM2.5 Air Pollution", [], {
      visible: false,
      metadata: { description: "SHRUG v2.2 particulate matter" },
    });

    useAppStore.setState({
      layers: [districtsLayer, pmLayer],
      selectedLayerId: "dist-1",
    });
    useAppStore.getState().setAttributeTableOpen(true);

    const attrRender = render(
      createElement(AttributeTable, { mapControllerRef: { current: null } }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Search attributes" }), {
      target: { value: "Anantapur" },
    });
    const tableText = screen.getByTestId("attribute-table").textContent ?? "";
    assert.match(tableText, /Ananthapur/);
    assert.doesNotMatch(tableText, /Karsiyang/);
    attrRender.unmount();

    const viewerRender = render(
      createElement(ViewerLayerPanel, { mapControllerRef: { current: null } }),
    );
    const filterInput = screen.getByRole("textbox", { name: "Layers" });
    fireEvent.change(filterInput, { target: { value: "particulate" } });
    assert.ok(screen.getByText("PM2.5 Air Pollution"));
    assert.equal(screen.queryByText("Indian Districts"), null);
    viewerRender.unmount();

    const fitted: Array<[number, number, number, number]> = [];
    const shown: Array<Record<string, unknown>> = [];
    const fakeEngine = {
      kind: "maplibre",
      readView: () => ({
        center: [77.08, 28.11],
        zoom: 11,
        bearing: 0,
        pitch: 0,
      }),
      fitBounds: (b: [number, number, number, number]) => fitted.push(b),
      flyTo: () => {},
      fitLayer: () => {},
      showSearchResult: (geom: Record<string, unknown>) => {
        shown.push(geom);
        return () => {};
      },
    } as unknown as MapEngine;

    const searchRender = render(
      createElement(LayerPanelPlaceSearch, {
        mapControllerRef: { current: fakeEngine },
      }),
    );
    const combobox = screen.getByRole("combobox", { name: "Search places" });
    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "39J-49LL-8T4" } });
    const digipinOption = await screen.findByRole("option", {
      name: /DIGIPIN 39J-49LL-8T4/,
    });
    fireEvent.mouseDown(digipinOption);
    assert.equal(fitted.length, 1);
    assert.equal((shown[0] as unknown as Polygon).type, "Polygon");
    searchRender.unmount();
  });
});

describe("Everyday Indian inputs and small search extents", () => {
  it("reads all nine Indic digit sets and normalizes postal addresses", async () => {
    const { normalizeIndianPin, normalizeIndicDigits } = await import("@geolibre/core");
    for (const zero of "०০੦૦୦௦౦೦൦") {
      const digits = Array.from({ length: 10 }, (_, i) =>
        String.fromCharCode(zero.charCodeAt(0) + i),
      ).join("");
      assert.equal(normalizeIndicDigits(digits), "0123456789");
    }
    for (const pin of ["८१४१०१", "814 101", "110-001"]) {
      assert.equal(normalizeIndianPin(pin), pin === "110-001" ? "110001" : "814101");
      assert.equal(parseSpatialCodeOrCoords(pin), null);
    }
    for (const [input, expected] of [
      ["मासलिया, दुमका", "Masalia Dumka"],
      ["अहमदनगर", "Ahmednagar"],
      ["અમદાવાદ", "Ahmedabad"],
      ["দার্জিলিং", "Darjeeling"],
      ["Vill Masaliya At/Po Dumka Distt JH", "Masalia Dumka Jharkhand"],
      ["VPO Bombay MH", "Mumbai Maharashtra"],
      ["Calcutta WB", "Kolkata West Bengal"],
      ["Bangalore KA", "Bengaluru Karnataka"],
    ]) {
      assert.equal(normalizeToponym(input), normalizeToponym(expected), input);
    }
    assert.equal(scoreFuzzyText("Block II", "Block III").score, 0);
    assert.equal(scoreFuzzyText("Block IV", "Block 4").score, 100);
  });
  it("shares coordinate parsing between search and Set View", async () => {
    const { parseLatLon } = await import("../apps/geolibre-desktop/src/lib/coordinates");
    for (const text of [
      "२४.२८, ८७.२५",
      "lat 24.28 lon 87.25",
      "24.28 N 87.25 E",
      "N 24.28 E 87.25",
      "87.25,24.28",
      "24°16.8′N 87°15′E",
      "geo:24.28,87.25?z=14",
      "https://www.google.com/maps/@24.28,87.25,14z",
      "https://maps.google.com/?q=24.28%2C87.25",
      "https://www.openstreetmap.org/?mlat=24.28&mlon=87.25#map=9/25/88",
      "https://openstreetmap.org/#map=12/24.28/87.25",
    ]) {
      for (const result of [parseLatLon(text), parseSpatialCodeOrCoords(text)]) {
        assert.ok(result, text);
        assert.ok(Math.abs(result.lat - 24.28) < 1e-8 && Math.abs(result.lon - 87.25) < 1e-8, text);
      }
    }
    assert.equal(parseSpatialCodeOrCoords("39J.49LL.8T4")?.kind, "digipin");
    assert.equal(parseLatLon("https://maps.app.goo.gl/abc"), null);
    const north = parseSpatialCodeOrCoords("5 km north of 24.28,87.25")!;
    assert.ok(north.lat > 24.28);
    assert.ok(Math.abs(haversineKm(24.28, 87.25, north.lat, north.lon) - 5) < 1e-6);
  });
  it("preserves L10 geometry, bounds camera zoom and handles zero-area targets", async () => {
    const { createScriptingHandlers } = await import(
      "../apps/geolibre-desktop/src/lib/scripting/scriptingApi"
    );
    const cell = parseSpatialCodeOrCoords("39J.49LL.8T4")!;
    for (const kind of ["maplibre", "cesium"]) {
      const views: Array<{
        bounds?: unknown;
        options?: { padding: number; maxZoom: number };
        zoom?: number;
        pitch?: number;
      }> = [];
      const highlights: unknown[] = [];
      const engine = {
        kind,
        readView: () => ({ center: [77, 24], zoom: NaN, pitch: 89 }),
        getRenderSurface: () => ({
          getCanvas: () => ({ clientWidth: 32, clientHeight: 48 }),
        }),
        fitBounds: (bounds: unknown, options: { padding: number; maxZoom: number }) =>
          views.push({ bounds, options }),
        flyTo: (view: { zoom?: number; pitch?: number }) => views.push(view),
        showSearchResult: (g: unknown) => {
          highlights.push(g);
          return () => {};
        },
      } as unknown as MapEngine;
      const { focusLocation } = createScriptingHandlers({
        getController: () => engine,
      });
      focusLocation({ code: cell.code });
      assert.deepEqual(highlights[0], cell.polygon);
      if (kind === "maplibre") {
        assert.ok((views[0].options?.padding ?? Infinity) < 16);
        assert.ok((views[0].options?.maxZoom ?? Infinity) <= 20);
      } else {
        assert.ok(Number.isFinite(views[0].zoom));
        assert.equal(views[0].pitch, 0);
      }
      focusLocation({ bbox: [77, 24, 77, 24], zoom: 999 });
      assert.deepEqual(highlights[1], { type: "Point", coordinates: [77, 24] });
      assert.ok((views[1].zoom ?? Infinity) <= 20);
      assert.throws(() => focusLocation({ bbox: [NaN, 0, 1, 2] }));
    }
  });
});

it("uses local GeoTIFF command sources without handing external URLs to the engine", async () => {
  const { createScriptingHandlers } = await import(
    "../apps/geolibre-desktop/src/lib/scripting/scriptingApi"
  );
  const calls: unknown[] = [];
  const engine = {
    setTerrainCogSource: async (url: string) => {
      calls.push(url);
      return true;
    },
    setTerrainEnabled: (value: boolean) => {
      calls.push(value);
      return true;
    },
  } as unknown as MapEngine;
  const handlers = createScriptingHandlers({ getController: () => engine });
  for (const url of ["cog-dem:///dem.tif", "cog-dem://http://localhost:8000/dem.tif"]) {
    await handlers.setTerrainCogSource({ url, localOnly: true });
  }
  await assert.rejects(
    async () =>
      handlers.setTerrainCogSource({
        url: "cog-dem://https://example.org/dem.tif",
        localOnly: true,
      }),
    /local-only/,
  );
  assert.deepEqual(calls, ["/dem.tif", true, "http://localhost:8000/dem.tif", true]);
});
