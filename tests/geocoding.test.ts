import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildForwardGeocodeUrl,
  buildReverseGeocodeUrl,
  CARTOCIUDAD_MIN_INTERVAL_MS,
  CARTOCIUDAD_PUBLIC_HOST,
  createEmptyProject,
  csvRowsToGeocodeRequests,
  fetchArcGISLocatorInfo,
  GeocoderServiceError,
  geocodeMatchToFeature,
  geocodeForward,
  geocodeSuggest,
  geocodeBboxesIntersect,
  geocoderMinIntervalMs,
  geocoderNeedsApiKey,
  geocoderSupportsBoundsFilter,
  geocodeReverse,
  GeocoderUnsupportedError,
  GEOCODING_PROVIDERS,
  getGeocoderConfig,
  getGeocodingProvider,
  isGeocodeMatchInBounds,
  isLocalUrl,
  localOnlyEnabled,
  nextDelayMs,
  parseProject,
  serializeProject,
  setGeocodingFetch,
  setGeocodingTokenProvider,
  nominatimResultToFeature,
  nominatimReverseResultToDisplay,
  normalizeGeocodingProviderId,
  normalizeSearchBounds,
  sanitizeArcGISStructuredFields,
  NOMINATIM_MIN_INTERVAL_MS,
  PUBLIC_GEOCODE_ROW_CAP,
  resolveGeocoderConfig,
  rowCap,
  shouldThrottle,
  unmatchedGeocodeFeature,
  usesBuiltInGeocoderEndpoints,
  type GeocoderConfig,
  type NominatimForwardResult,
} from "@geolibre/core";

const PUBLIC_FORWARD = "https://nominatim.openstreetmap.org/search";
const PUBLIC_REVERSE = "https://nominatim.openstreetmap.org/reverse";
const SELF_HOSTED = "https://geocoder.example.org/search";

describe("buildForwardGeocodeUrl", () => {
  it("encodes the query and sets jsonv2 defaults", () => {
    const url = new URL(buildForwardGeocodeUrl(PUBLIC_FORWARD, "1600 Pennsylvania Ave, DC"));
    assert.equal(url.searchParams.get("q"), "1600 Pennsylvania Ave, DC");
    assert.equal(url.searchParams.get("format"), "jsonv2");
    assert.equal(url.searchParams.get("addressdetails"), "1");
    assert.equal(url.searchParams.get("limit"), "1");
    assert.equal(url.searchParams.get("email"), null);
  });

  it("includes email and limit when provided and respects the endpoint", () => {
    const url = new URL(
      buildForwardGeocodeUrl(SELF_HOSTED, "Paris", {
        email: "me@example.org",
        limit: 5,
      }),
    );
    assert.equal(url.hostname, "geocoder.example.org");
    assert.equal(url.searchParams.get("email"), "me@example.org");
    assert.equal(url.searchParams.get("limit"), "5");
  });
});

describe("buildReverseGeocodeUrl", () => {
  it("places lat/lon in the right params", () => {
    const url = new URL(buildReverseGeocodeUrl(PUBLIC_REVERSE, -77.04, 38.89));
    assert.equal(url.searchParams.get("lat"), "38.89");
    assert.equal(url.searchParams.get("lon"), "-77.04");
    assert.equal(url.searchParams.get("format"), "jsonv2");
  });

  it("adds zoom and email when supplied", () => {
    const url = new URL(
      buildReverseGeocodeUrl(PUBLIC_REVERSE, 0, 0, {
        zoom: 14,
        email: "me@example.org",
      }),
    );
    assert.equal(url.searchParams.get("zoom"), "14");
    assert.equal(url.searchParams.get("email"), "me@example.org");
  });
});

describe("nominatimResultToFeature", () => {
  const result: NominatimForwardResult = {
    lat: "38.8977",
    lon: "-77.0365",
    display_name: "White House, Washington, DC",
    importance: "0.85",
  };

  it("builds a [lon, lat] point carrying original columns and geocode_* props", () => {
    const feature = nominatimResultToFeature(result, { city: "DC", id: "1" });
    assert.ok(feature);
    assert.deepEqual(feature.geometry.coordinates, [-77.0365, 38.8977]);
    assert.equal(feature.properties?.city, "DC");
    assert.equal(feature.properties?.id, "1");
    assert.equal(feature.properties?.geocode_lat, 38.8977);
    assert.equal(feature.properties?.geocode_lon, -77.0365);
    assert.equal(feature.properties?.geocode_display_name, "White House, Washington, DC");
    // importance is coerced from string to number.
    assert.equal(feature.properties?.geocode_importance, 0.85);
  });

  it("does not clobber an existing geocode_lat column", () => {
    const feature = nominatimResultToFeature(result, { geocode_lat: "orig" });
    assert.ok(feature);
    assert.equal(feature.properties?.geocode_lat, "orig");
    assert.equal(feature.properties?.geocode_lat_2, 38.8977);
  });

  it("returns null when coordinates are not finite", () => {
    assert.equal(nominatimResultToFeature({ lat: "nope", lon: "x" }), null);
  });

  it("coerces a missing importance to null", () => {
    const feature = nominatimResultToFeature({
      lat: "1",
      lon: "2",
    });
    assert.equal(feature?.properties?.geocode_importance, null);
  });
});

describe("nominatimReverseResultToDisplay", () => {
  it("returns the display name and address parts", () => {
    const display = nominatimReverseResultToDisplay({
      display_name: "10 Downing St, London",
      address: { road: "Downing Street", city: "London" },
    });
    assert.deepEqual(display, {
      displayName: "10 Downing St, London",
      parts: { road: "Downing Street", city: "London" },
    });
  });

  it("returns null on an error result, null input, or empty name", () => {
    assert.equal(nominatimReverseResultToDisplay({ error: "Unable to geocode" }), null);
    assert.equal(nominatimReverseResultToDisplay(null), null);
    assert.equal(nominatimReverseResultToDisplay({ display_name: "  " }), null);
  });
});

describe("csvRowsToGeocodeRequests", () => {
  const rows = [
    { addr: "1 Main St", city: "Springfield" },
    { addr: "", city: "Nowhere" },
    { addr: "  ", city: "" },
    { addr: "2 Oak Ave", city: "Shelbyville" },
  ];

  it("builds one request per non-empty address, preserving the source row", () => {
    const requests = csvRowsToGeocodeRequests(rows, ["addr"]);
    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests.map((r) => r.index),
      [0, 3],
    );
    assert.equal(requests[0].address, "1 Main St");
    assert.deepEqual(requests[0].row, rows[0]);
  });

  it("joins multiple address columns with ', ' and trims", () => {
    const requests = csvRowsToGeocodeRequests(rows, ["addr", "city"]);
    assert.equal(requests[0].address, "1 Main St, Springfield");
    // Row 1 has an empty addr but a city, so it is still geocodable.
    assert.equal(requests[1].address, "Nowhere");
  });
});

describe("nextDelayMs", () => {
  it("returns 0 for the first request", () => {
    assert.equal(nextDelayMs(null, 1000, NOMINATIM_MIN_INTERVAL_MS), 0);
  });

  it("returns the remaining wait measured from the last start", () => {
    assert.equal(nextDelayMs(1000, 1300, 1100), 800);
  });

  it("clamps to 0 once enough time has elapsed", () => {
    assert.equal(nextDelayMs(1000, 5000, 1100), 0);
  });
});

describe("shouldThrottle / rowCap", () => {
  it("throttles and caps the public Nominatim host", () => {
    assert.equal(shouldThrottle(PUBLIC_FORWARD), true);
    assert.equal(rowCap(PUBLIC_FORWARD), PUBLIC_GEOCODE_ROW_CAP);
  });

  it("does not throttle or cap a self-hosted endpoint", () => {
    assert.equal(shouldThrottle(SELF_HOSTED), false);
    assert.equal(rowCap(SELF_HOSTED), Number.POSITIVE_INFINITY);
  });

  it("throttles defensively when the endpoint does not parse", () => {
    assert.equal(shouldThrottle("not a url"), true);
  });
});

describe("geocoderMinIntervalMs", () => {
  const CARTOCIUDAD = "https://www.cartociudad.es/geocoder/api/geocoder/find";

  it("paces by hostname: only the public Nominatim host", () => {
    assert.equal(geocoderMinIntervalMs(PUBLIC_FORWARD), NOMINATIM_MIN_INTERVAL_MS);
    assert.equal(geocoderMinIntervalMs(SELF_HOSTED), 0);
    assert.equal(geocoderMinIntervalMs("https://api.mapbox.com/x"), 0);
  });

  it("paces the public CartoCiudad host gently, without Nominatim's row cap", () => {
    assert.equal(geocoderMinIntervalMs(CARTOCIUDAD), CARTOCIUDAD_MIN_INTERVAL_MS);
    assert.equal(
      geocoderMinIntervalMs(`https://${CARTOCIUDAD_PUBLIC_HOST}/x`),
      CARTOCIUDAD_MIN_INTERVAL_MS,
    );
    assert.ok(CARTOCIUDAD_MIN_INTERVAL_MS < NOMINATIM_MIN_INTERVAL_MS);
    // Paced, but not subject to Nominatim's published policy gate.
    assert.equal(shouldThrottle(CARTOCIUDAD), false);
    assert.equal(rowCap(CARTOCIUDAD), Number.POSITIVE_INFINITY);
  });

  it("paces any provider pointed at the public Nominatim host (matches rowCap)", () => {
    // A non-Nominatim provider aimed at the public host must still be paced.
    assert.equal(geocoderMinIntervalMs(PUBLIC_FORWARD), NOMINATIM_MIN_INTERVAL_MS);
    assert.equal(rowCap(PUBLIC_FORWARD), PUBLIC_GEOCODE_ROW_CAP);
  });
});

describe("geocoderNeedsApiKey", () => {
  it("requires a key for the keyed providers", () => {
    for (const providerId of ["arcgis", "mapbox", "google"] as const) {
      assert.equal(geocoderNeedsApiKey(resolveGeocoderConfig({ providerId, apiKeys: {} })), true);
    }
  });

  it("requires a key for hosted Pelias but not a self-hosted endpoint", () => {
    assert.equal(
      geocoderNeedsApiKey(resolveGeocoderConfig({ providerId: "pelias", apiKeys: {} })),
      true,
    );
    assert.equal(
      geocoderNeedsApiKey(
        resolveGeocoderConfig({
          providerId: "pelias",
          apiKeys: {},
          forwardEndpoint: "https://pelias.internal.example.org/v1/search",
        }),
      ),
      false,
    );
  });

  it("never requires a key for Nominatim", () => {
    assert.equal(
      geocoderNeedsApiKey(resolveGeocoderConfig({ providerId: "nominatim", apiKeys: {} })),
      false,
    );
  });
});

describe("provider registry", () => {
  it("exposes Nominatim first as the default", () => {
    assert.equal(GEOCODING_PROVIDERS[0].id, "nominatim");
  });

  it("includes the proposed alternatives", () => {
    const ids = GEOCODING_PROVIDERS.map((p) => p.id).sort();
    assert.deepEqual(ids, [
      "arcgis",
      "arcgis-locator",
      "cartociudad",
      "google",
      "mapbox",
      "mapricot",
      "nominatim",
      "none",
      "pelias",
      "tianditu",
    ]);
  });

  it("normalizes unknown provider ids to Nominatim", () => {
    assert.equal(normalizeGeocodingProviderId("bogus"), "nominatim");
    assert.equal(normalizeGeocodingProviderId(undefined), "nominatim");
    assert.equal(normalizeGeocodingProviderId("mapbox"), "mapbox");
  });

  it("getGeocodingProvider falls back to Nominatim for unknown ids", () => {
    assert.equal(getGeocodingProvider("bogus").id, "nominatim");
  });
});

describe("resolveGeocoderConfig", () => {
  it("uses the provider's default endpoints and its API key", () => {
    const config = resolveGeocoderConfig({
      providerId: "mapbox",
      apiKeys: { mapbox: "pk.test", google: "g" },
    });
    assert.equal(config.providerId, "mapbox");
    assert.equal(config.apiKey, "pk.test");
    assert.equal(config.forwardEndpoint, "https://api.mapbox.com/geocoding/v5/mapbox.places");
  });

  it("lets a custom endpoint override the default", () => {
    const config = resolveGeocoderConfig({
      providerId: "nominatim",
      apiKeys: {},
      forwardEndpoint: "https://geocoder.example.org/search",
    });
    assert.equal(config.forwardEndpoint, "https://geocoder.example.org/search");
  });

  it("defaults to Nominatim with no API key", () => {
    const config = resolveGeocoderConfig({ apiKeys: {} });
    assert.equal(config.providerId, "nominatim");
    assert.equal(config.apiKey, undefined);
  });
});

function configFor(providerId: GeocoderConfig["providerId"], apiKey?: string): GeocoderConfig {
  const provider = getGeocodingProvider(providerId);
  return {
    providerId,
    forwardEndpoint: provider.defaultForwardEndpoint,
    reverseEndpoint: provider.defaultReverseEndpoint,
    apiKey,
  };
}

describe("ArcGIS provider", () => {
  const provider = getGeocodingProvider("arcgis");
  const config = configFor("arcgis", "tok");

  it("builds a SingleLine forward URL with a token", () => {
    const url = new URL(provider.buildForwardUrl(config, "Paris", { limit: 2 }));
    assert.equal(url.searchParams.get("SingleLine"), "Paris");
    assert.equal(url.searchParams.get("f"), "json");
    assert.equal(url.searchParams.get("maxLocations"), "2");
    assert.equal(url.searchParams.get("token"), "tok");
  });

  it("parses candidates into matches", () => {
    const matches = provider.parseForward({
      candidates: [
        { address: "Paris, France", location: { x: 2.35, y: 48.85 }, score: 99 },
        { address: "bad", location: { x: "nan", y: 1 } },
      ],
    });
    assert.equal(matches.length, 1);
    assert.deepEqual(
      [matches[0].lon, matches[0].lat, matches[0].displayName, matches[0].score],
      [2.35, 48.85, "Paris, France", 99],
    );
  });

  it("parses a reverse address from LongLabel and stringifies numeric parts", () => {
    assert.deepEqual(
      provider.parseReverse({
        address: { LongLabel: "1 Infinite Loop", Score: 100 },
      }),
      {
        displayName: "1 Infinite Loop",
        parts: { LongLabel: "1 Infinite Loop", Score: "100" },
      },
    );
    assert.equal(provider.parseReverse({}), null);
  });
});

describe("Mapbox provider", () => {
  const provider = getGeocodingProvider("mapbox");
  const config = configFor("mapbox", "pk.tok");

  it("builds a path-style forward URL with the access token", () => {
    const url = new URL(provider.buildForwardUrl(config, "San Francisco, CA", { limit: 1 }));
    assert.ok(url.pathname.endsWith("/San%20Francisco%2C%20CA.json"));
    assert.equal(url.searchParams.get("access_token"), "pk.tok");
    assert.equal(url.searchParams.get("limit"), "1");
  });

  it("parses features using center coordinates and relevance", () => {
    const matches = provider.parseForward({
      features: [{ place_name: "San Francisco", center: [-122.42, 37.77], relevance: 0.9 }],
    });
    assert.deepEqual(
      [matches[0].lon, matches[0].lat, matches[0].displayName, matches[0].score],
      [-122.42, 37.77, "San Francisco", 0.9],
    );
  });

  it("builds a lon,lat reverse URL", () => {
    const url = new URL(provider.buildReverseUrl(config, -122.42, 37.77, {}));
    assert.ok(url.pathname.endsWith("/-122.42,37.77.json"));
    assert.equal(url.searchParams.get("access_token"), "pk.tok");
  });
});

describe("Google provider", () => {
  const provider = getGeocodingProvider("google");
  const config = configFor("google", "key");

  it("builds a forward URL with address and key", () => {
    const url = new URL(provider.buildForwardUrl(config, "Berlin", {}));
    assert.equal(url.searchParams.get("address"), "Berlin");
    assert.equal(url.searchParams.get("key"), "key");
  });

  it("builds a reverse URL with latlng ordered lat,lng", () => {
    const url = new URL(provider.buildReverseUrl(config, 13.4, 52.52, {}));
    assert.equal(url.searchParams.get("latlng"), "52.52,13.4");
  });

  it("parses results from geometry.location and formatted_address", () => {
    const matches = provider.parseForward({
      status: "OK",
      results: [
        {
          formatted_address: "Berlin, Germany",
          geometry: { location: { lat: 52.52, lng: 13.4 } },
        },
      ],
    });
    assert.deepEqual(
      [matches[0].lon, matches[0].lat, matches[0].displayName, matches[0].score],
      [13.4, 52.52, "Berlin, Germany", null],
    );
    assert.deepEqual(
      provider.parseReverse({
        results: [{ formatted_address: "Berlin, Germany" }],
      }),
      { displayName: "Berlin, Germany", parts: {} },
    );
  });

  it("throws on an error status returned with HTTP 200, but not ZERO_RESULTS", () => {
    assert.throws(
      () =>
        provider.parseForward({
          status: "REQUEST_DENIED",
          error_message: "The provided API key is invalid.",
        }),
      /REQUEST_DENIED/,
    );
    assert.deepEqual(provider.parseForward({ status: "ZERO_RESULTS", results: [] }), []);
  });
});

describe("provider key requirements", () => {
  it("flags keyed providers as requiring a key", () => {
    for (const id of ["arcgis", "mapbox", "google"] as const) {
      const provider = getGeocodingProvider(id);
      assert.equal(provider.requiresApiKey, true);
      assert.equal(provider.acceptsApiKey, true);
    }
  });

  it("treats Pelias as optionally keyed and Nominatim as keyless", () => {
    const pelias = getGeocodingProvider("pelias");
    assert.equal(pelias.requiresApiKey, false);
    assert.equal(pelias.acceptsApiKey, true);
    const nominatim = getGeocodingProvider("nominatim");
    assert.equal(nominatim.requiresApiKey, false);
    assert.equal(nominatim.acceptsApiKey, false);
  });
});

describe("Pelias provider", () => {
  const provider = getGeocodingProvider("pelias");
  const config = configFor("pelias", "pel-key");

  it("builds a text forward URL with size and api_key", () => {
    const url = new URL(provider.buildForwardUrl(config, "Oslo", { limit: 3 }));
    assert.equal(url.searchParams.get("text"), "Oslo");
    assert.equal(url.searchParams.get("size"), "3");
    assert.equal(url.searchParams.get("api_key"), "pel-key");
  });

  it("parses a GeoJSON FeatureCollection into matches", () => {
    const matches = provider.parseForward({
      features: [
        {
          geometry: { type: "Point", coordinates: [10.74, 59.91] },
          properties: { label: "Oslo, Norway", confidence: 0.95 },
        },
      ],
    });
    assert.deepEqual(
      [matches[0].lon, matches[0].lat, matches[0].displayName, matches[0].score],
      [10.74, 59.91, "Oslo, Norway", 0.95],
    );
  });
});

describe("geocodeMatchToFeature", () => {
  it("builds a [lon, lat] point carrying the original row", () => {
    const feature = geocodeMatchToFeature(
      { lat: 48.85, lon: 2.35, displayName: "Paris", score: 0.9 },
      { id: "1" },
    );
    assert.ok(feature);
    assert.deepEqual(feature.geometry.coordinates, [2.35, 48.85]);
    assert.equal(feature.properties?.id, "1");
    assert.equal(feature.properties?.geocode_display_name, "Paris");
    assert.equal(feature.properties?.geocode_importance, 0.9);
  });

  it("returns null for non-finite coordinates", () => {
    assert.equal(geocodeMatchToFeature({ lat: NaN, lon: 0, displayName: "", score: null }), null);
  });

  it("stamps provider and matched status only when extra.providerId is passed", () => {
    const withoutExtra = geocodeMatchToFeature(
      { lat: 48.85, lon: 2.35, displayName: "Paris", score: 0.9 },
      { id: "1" },
    );
    assert.ok(withoutExtra);
    assert.equal(withoutExtra.properties?.geocode_provider, undefined);
    assert.equal(withoutExtra.properties?.geocode_status, undefined);

    const withExtra = geocodeMatchToFeature(
      { lat: 48.85, lon: 2.35, displayName: "Paris", score: 0.9 },
      { id: "1" },
      { providerId: "nominatim" },
    );
    assert.ok(withExtra);
    assert.equal(withExtra.properties?.geocode_provider, "nominatim");
    assert.equal(withExtra.properties?.geocode_status, "matched");
  });
});

describe("unmatchedGeocodeFeature", () => {
  it("builds a null-geometry feature flagged unmatched, keeping the original row", () => {
    const feature = unmatchedGeocodeFeature({ id: "2", address: "nowhere" }, "nominatim");
    assert.equal(feature.geometry, null);
    assert.equal(feature.properties?.id, "2");
    assert.equal(feature.properties?.address, "nowhere");
    assert.equal(feature.properties?.geocode_status, "unmatched");
    assert.equal(feature.properties?.geocode_provider, "nominatim");
  });

  it("de-duplicates against an existing geocode_status column instead of clobbering it", () => {
    const feature = unmatchedGeocodeFeature({ geocode_status: "original value" }, "mapbox");
    assert.equal(feature.properties?.geocode_status, "original value");
    assert.equal(feature.properties?.geocode_status_2, "unmatched");
  });
});

describe("setGeocodingFetch", () => {
  const NOMINATIM: GeocoderConfig = {
    providerId: "nominatim",
    forwardEndpoint: PUBLIC_FORWARD,
    reverseEndpoint: PUBLIC_REVERSE,
  };

  it("routes forward geocoding through the injected fetch", async () => {
    const seen: string[] = [];
    const fake: typeof globalThis.fetch = (input) => {
      seen.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify([{ lat: "48.85", lon: "2.35", display_name: "Paris" }]), {
          status: 200,
        }),
      );
    };
    setGeocodingFetch(fake);
    try {
      const matches = await geocodeForward("Paris", { config: NOMINATIM });
      assert.equal(matches.length, 1);
      assert.equal(matches[0]?.displayName, "Paris");
      assert.equal(seen.length, 1);
      assert.ok(seen[0]?.startsWith(PUBLIC_FORWARD));
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("routes reverse geocoding through the injected fetch", async () => {
    const seen: string[] = [];
    const fake: typeof globalThis.fetch = (input) => {
      seen.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ display_name: "Paris, France", address: {} }), {
          status: 200,
        }),
      );
    };
    setGeocodingFetch(fake);
    try {
      const result = await geocodeReverse(2.35, 48.85, { config: NOMINATIM });
      assert.equal(result?.displayName, "Paris, France");
      assert.equal(seen.length, 1);
      assert.ok(seen[0]?.startsWith(PUBLIC_REVERSE));
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("propagates a non-ok response from the injected fetch as an error", async () => {
    setGeocodingFetch(() => Promise.resolve(new Response("nope", { status: 429 })));
    try {
      await assert.rejects(() => geocodeForward("Paris", { config: NOMINATIM }), /HTTP 429/);
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("treats an HTTP 204 or empty body as no results rather than a parse error", async () => {
    // CartoCiudad answers an unmatched query this way; `response.json()` on an
    // empty body would throw and surface as "Search failed" instead of no match.
    setGeocodingFetch(() => Promise.resolve(new Response(null, { status: 204 })));
    try {
      assert.deepEqual(await geocodeForward("zzzqqq", { config: NOMINATIM }), []);
      assert.equal(await geocodeReverse(2.35, 48.85, { config: NOMINATIM }), null);
    } finally {
      setGeocodingFetch(null);
    }
    setGeocodingFetch(() => Promise.resolve(new Response("   ", { status: 200 })));
    try {
      assert.deepEqual(await geocodeForward("zzzqqq", { config: NOMINATIM }), []);
      assert.equal(await geocodeReverse(2.35, 48.85, { config: NOMINATIM }), null);
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("wraps an unwrapped longitude from a repeated world copy into range", async () => {
    // MapLibre reports lngLat.lng unwrapped for clicks on non-primary world
    // copies, so 210 must reach the provider as -150, not be dropped.
    const seen: string[] = [];
    setGeocodingFetch((input) => {
      seen.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ display_name: "Somewhere", address: {} }), { status: 200 }),
      );
    });
    try {
      const result = await geocodeReverse(210, 48.85, { config: NOMINATIM });
      assert.equal(result?.displayName, "Somewhere");
      assert.equal(new URL(seen[0]!).searchParams.get("lon"), "-150");
      // An in-range longitude is passed through untouched — the modulo
      // round-trip would otherwise return -3.7 as -3.7000000000000455.
      await geocodeReverse(-3.7, 40.4, { config: NOMINATIM });
      assert.equal(new URL(seen[1]!).searchParams.get("lon"), "-3.7");
    } finally {
      setGeocodingFetch(null);
    }
  });
});

// --- CartoCiudad provider tests -------------------------------------------

describe("CartoCiudad provider", () => {
  const provider = getGeocodingProvider("cartociudad");

  it("is registered with correct metadata", () => {
    assert.equal(provider.id, "cartociudad");
    assert.equal(provider.label, "CartoCiudad (IGN España)");
    assert.equal(provider.forward, true);
    assert.equal(provider.reverse, true);
    assert.equal(provider.requiresApiKey, false);
    assert.equal(provider.acceptsApiKey, false);
  });

  it("builds a forward URL with q param", () => {
    const config = configFor("cartociudad");
    const url = new URL(provider.buildForwardUrl(config, "Calle Mayor 1, Madrid", {}));
    assert.equal(url.searchParams.get("q"), "Calle Mayor 1, Madrid");
    assert.ok(url.hostname.includes("cartociudad"));
    assert.ok(url.pathname.includes("find"));
  });

  it("parses a forward result object into a single match", () => {
    const matches = provider.parseForward({
      lat: 40.416461059323886,
      lng: -3.7046584169537073,
      address: "MAYOR",
      tip_via: "CALLE",
      portalNumber: 1,
      postalCode: "28013",
      poblacion: "Madrid",
      muni: "Madrid",
      province: "Madrid",
      type: "portal",
      refCatastral: "0343302VK4704C",
      state: 0,
    });
    assert.equal(matches.length, 1);
    const m = matches[0];
    assert.deepEqual([m.lat, m.lon], [40.416461059323886, -3.7046584169537073]);
    assert.ok(m.displayName.includes("MAYOR"));
    assert.ok(m.displayName.includes("Madrid"));
    assert.equal(m.score, null);
  });

  it("returns empty array for null/undefined forward data", () => {
    assert.deepEqual(provider.parseForward(null), []);
    assert.deepEqual(provider.parseForward(undefined), []);
  });

  it("returns empty array when lat/lng are missing, null, or blank", () => {
    assert.deepEqual(provider.parseForward({ address: "No coords" }), []);
    assert.deepEqual(provider.parseForward({ lat: null, lng: null, address: "Null coords" }), []);
    assert.deepEqual(provider.parseForward({ lat: "", lng: "", address: "Empty coords" }), []);
  });

  it("returns empty array for non-finite or out-of-range forward coordinates", () => {
    assert.deepEqual(provider.parseForward({ lat: NaN, lng: -3.7, address: "NaN lat" }), []);
    assert.deepEqual(provider.parseForward({ lat: 40.4, lng: Infinity, address: "Inf lng" }), []);
    assert.deepEqual(provider.parseForward({ lat: "NaN", lng: "invalid", address: "Junk" }), []);
    assert.deepEqual(provider.parseForward({ lat: 95, lng: -3.7, address: "Lat too high" }), []);
    assert.deepEqual(provider.parseForward({ lat: 40.4, lng: 200, address: "Lng too high" }), []);
  });

  it("returns empty array when the response is an array rather than an object", () => {
    // `find` answers with one object even for an ambiguous query; an array is a
    // shape we do not understand, not a candidate list to pick the first of.
    assert.deepEqual(provider.parseForward([{ lat: 40.4, lng: -3.7, address: "MAYOR" }]), []);
  });

  it("omits a blank portal number instead of appending a trailing space", () => {
    const matches = provider.parseForward({
      lat: 40.4,
      lng: -3.7,
      tip_via: "CALLE",
      address: "MAYOR",
      portalNumber: "",
      poblacion: "Madrid",
    });
    assert.equal(matches.length, 1);
    assert.ok(matches[0].displayName.startsWith("CALLE MAYOR,"));
  });

  it("falls back to muni for the locality when poblacion is absent", () => {
    // Shape taken from a live "A-6 km 120" response: a road kilometre point
    // carries muni but no poblacion, so the municipality must not be dropped.
    const matches = provider.parseForward({
      lat: 40.9,
      lng: -4.8,
      address: "A-6",
      postalCode: "05296",
      poblacion: null,
      muni: "Espinosa de los Caballeros",
      province: "Ávila",
      type: "portal",
    });
    assert.equal(matches.length, 1);
    assert.ok(matches[0].displayName.includes("05296 Espinosa de los Caballeros"));
  });

  it("prefers poblacion over muni when both are present", () => {
    const matches = provider.parseForward({
      lat: 42.05,
      lng: 1.74,
      address: "Cal Mayoral",
      poblacion: "Cal Mayoral",
      muni: "l'Espunyola",
      province: "Barcelona",
    });
    assert.equal(matches.length, 1);
    assert.ok(matches[0].displayName.includes("Cal Mayoral"));
    assert.ok(!matches[0].displayName.includes("Espunyola"));
  });

  it("builds a reverse URL with lat/lon params", () => {
    const config = configFor("cartociudad");
    const url = new URL(provider.buildReverseUrl(config, -3.7038, 40.4168, {}));
    assert.equal(url.searchParams.get("lat"), "40.4168");
    assert.equal(url.searchParams.get("lon"), "-3.7038");
    assert.ok(url.pathname.includes("reverseGeocode"));
  });

  it("parses a reverse result into display + structured parts", () => {
    const result = provider.parseReverse({
      lat: 40.41652681555059,
      lng: -3.7037876690807514,
      address: "PUERTA DEL SOL",
      tip_via: "PLAZA",
      portalNumber: 7,
      postalCode: "28012",
      poblacion: "Madrid",
      muni: "Madrid",
      province: "Madrid",
      type: "portal",
      refCatastral: "0444101VK4704C",
      state: 0,
    });
    assert.ok(result);
    assert.ok(result!.displayName.includes("PUERTA DEL SOL"));
    assert.equal(result!.parts.tip_via, "PLAZA");
    assert.equal(result!.parts.postalCode, "28012");
    assert.equal(result!.parts.refCatastral, "0444101VK4704C");
    assert.equal(result!.parts.province, "Madrid");
  });

  it("returns null for null/undefined reverse data", () => {
    assert.equal(provider.parseReverse(null), null);
    assert.equal(provider.parseReverse(undefined), null);
  });

  it("returns null for non-finite or out-of-range reverse coordinates", () => {
    assert.equal(provider.parseReverse({ address: "No coords" }), null);
    assert.equal(provider.parseReverse({ lat: null, lng: null, address: "Null" }), null);
    assert.equal(provider.parseReverse({ lat: "NaN", lng: "invalid", address: "Junk" }), null);
    assert.equal(provider.parseReverse({ lat: 95, lng: -3.7, address: "Lat too high" }), null);
    assert.equal(provider.parseReverse({ lat: 40.4, lng: -200, address: "Lng too low" }), null);
  });

  it("does not require an API key", () => {
    assert.equal(
      geocoderNeedsApiKey(resolveGeocoderConfig({ providerId: "cartociudad", apiKeys: {} })),
      false,
    );
  });

  it("rejects non-finite and out-of-bounds coordinates in geocodeReverse", async () => {
    // Longitude is wrapped rather than rejected (see the world-copy test above),
    // so only a non-finite longitude or an impossible latitude short-circuits.
    assert.equal(await geocodeReverse(NaN, 40.4), null);
    assert.equal(await geocodeReverse(-3.7, Infinity), null);
    assert.equal(await geocodeReverse(-3.7, -95), null);
    assert.equal(await geocodeReverse(-3.7, 95), null);
  });
});

describe("Mapricot", () => {
  const config = resolveGeocoderConfig({
    providerId: "mapricot",
    apiKeys: { mapricot: "mapricot_pk_example" },
  });
  const data = {
    results: [
      {
        lat: 45.52,
        lon: -122.67,
        label: "Portland, Oregon, United States",
        address: { locality: "Portland", countryCode: "US" },
      },
    ],
  };

  it("uses bearer authentication, encodes queries and normalizes both responses", async () => {
    const urls: URL[] = [];
    setGeocodingFetch((input, init) => {
      urls.push(new URL(String(input)));
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer mapricot_pk_example");
      assert.equal(init?.redirect, "error");
      return Promise.resolve(Response.json(data));
    });
    try {
      assert.deepEqual(await geocodeForward("Portland & vicinity", { config, limit: 3 }), [
        {
          lat: 45.52,
          lon: -122.67,
          displayName: data.results[0].label,
          score: null,
        },
      ]);
      assert.deepEqual(await geocodeReverse(-122.67, 45.52, { config }), {
        displayName: data.results[0].label,
        parts: { locality: "Portland", countryCode: "US" },
      });
      assert.equal(urls[0].searchParams.get("q"), "Portland & vicinity");
      assert.equal(urls[0].searchParams.get("limit"), "3");
      assert.equal(urls[1].searchParams.get("lat"), "45.52");
      assert.equal(urls[1].searchParams.get("lon"), "-122.67");
      assert.ok(urls.every((url) => !url.href.includes("mapricot_pk_example")));
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("rejects missing keys, server keys in web builds, and custom endpoints before fetching", async () => {
    setGeocodingFetch(() => {
      throw new Error("Unexpected fetch");
    });
    try {
      await assert.rejects(
        geocodeForward("Portland", {
          config: { ...config, apiKey: undefined },
        }),
        { name: "GeocoderServiceError", code: 401, message: /requires an API key/ },
      );
      await assert.rejects(
        geocodeReverse(-122.67, 45.52, {
          config: { ...config, apiKey: "mapricot_sk_example" },
        }),
        { name: "GeocoderServiceError", code: 401, message: /browser key/ },
      );
      await assert.rejects(
        geocodeForward("Portland", {
          config: { ...config, forwardEndpoint: "https://evil.example/search" },
        }),
        /official HTTPS/,
      );
      await assert.rejects(
        geocodeReverse(0, 0, {
          config: {
            ...config,
            reverseEndpoint: "https://api.mapricot.com.example.org/reverse",
          },
        }),
        /official HTTPS/,
      );
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("rejects Mapricot credentials paired with another provider before any request", async () => {
    const globals = globalThis as { window?: unknown };
    const previous = globals.window;
    let dispatched = 0;
    setGeocodingFetch(() => {
      dispatched++;
      return Promise.resolve(Response.json({}));
    });
    try {
      for (const key of ["mapricot_sk_example", "mapricot_pk_example"]) {
        // Simulate the merged Environment override used by Reverse Geocode:
        // the provider changes but the device-stored Mapricot credential remains.
        globals.window = {
          __GEOLIBRE_RUNTIME_ENV__: {
            VITE_GEOCODER_PROVIDER: "google",
            VITE_GEOCODER_API_KEY: key,
            VITE_GEOCODER_ENDPOINT: "https://example.invalid/search",
            VITE_GEOCODER_REVERSE_ENDPOINT: "https://example.invalid/reverse",
          },
        };
        const error = {
          name: "GeocoderServiceError",
          code: 401,
          message: /Mapricot API key cannot be used with another geocoding provider/,
        };
        await assert.rejects(geocodeForward("Portland"), error);
        await assert.rejects(geocodeReverse(-122.67, 45.52), error);

        const explicit = { ...resolveGeocoderConfig({ providerId: "mapbox" }), apiKey: key };
        await assert.rejects(geocodeForward("Portland", { config: explicit }), error);
        await assert.rejects(geocodeReverse(-122.67, 45.52, { config: explicit }), error);
      }
      assert.equal(dispatched, 0);
    } finally {
      globals.window = previous;
      setGeocodingFetch(null);
    }
  });

  it("ignores endpoint overrides left over from another provider", () => {
    const globals = globalThis as { window?: unknown };
    const previous = globals.window;
    const custom = {
      providerId: "mapricot",
      forwardEndpoint: "https://photon.example/search",
      reverseEndpoint: "https://photon.example/reverse",
    };
    globals.window = {
      __GEOLIBRE_RUNTIME_ENV__: {
        VITE_GEOCODER_PROVIDER: "mapricot",
        VITE_GEOCODER_ENDPOINT: custom.forwardEndpoint,
        VITE_GEOCODER_REVERSE_ENDPOINT: custom.reverseEndpoint,
      },
    };
    try {
      for (const resolved of [resolveGeocoderConfig(custom), getGeocoderConfig()]) {
        assert.equal(resolved.forwardEndpoint, "https://api.mapricot.com/geocoding/v1/search");
        assert.equal(resolved.reverseEndpoint, "https://api.mapricot.com/geocoding/v1/reverse");
      }
      assert.equal(usesBuiltInGeocoderEndpoints(custom), true);
    } finally {
      globals.window = previous;
    }
  });

  it("lets a keyless provider run with a leftover Mapricot key, without sending it", async () => {
    const urls: string[] = [];
    setGeocodingFetch((input, init) => {
      urls.push(`${String(input)} ${JSON.stringify(init?.headers)}`);
      return Promise.resolve(Response.json({ display_name: "Portland" }));
    });
    try {
      const nominatim = {
        ...resolveGeocoderConfig({ providerId: "nominatim" }),
        apiKey: "mapricot_sk_example",
      };
      assert.equal(
        (await geocodeReverse(-122.67, 45.52, { config: nominatim }))?.displayName,
        "Portland",
      );
      assert.equal(urls.length, 1);
      assert.doesNotMatch(urls[0], /mapricot/);
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("uses a server key only with native transport", async () => {
    setGeocodingFetch((_input, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer mapricot_sk_example");
      return Promise.resolve(Response.json(data));
    }, true);
    try {
      await assert.rejects(geocodeForward("Portland", { config }), {
        name: "GeocoderServiceError",
        code: 401,
        message: /server key/,
      });
      assert.equal(
        (
          await geocodeForward("Portland", {
            config: { ...config, apiKey: "mapricot_sk_example" },
          })
        ).length,
        1,
      );
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("handles empty and malformed results without inventing coordinates", () => {
    const provider = getGeocodingProvider("mapricot");
    assert.deepEqual(
      provider.parseForward({
        results: [null, { lat: null, lon: 0 }, { lat: 99, lon: 0, label: "Bad" }],
      }),
      [],
    );
    assert.equal(provider.parseReverse({ results: [] }), null);
  });
});

describe("spatial search bounds normalization and intersection", () => {
  it("preserves standard WGS 84 extents and wraps repeated world copies", () => {
    assert.deepEqual(normalizeSearchBounds([-84.5, 35.8, -83.5, 36.2]), {
      kind: "valid",
      bounds: [-84.5, 35.8, -83.5, 36.2],
    });
    assert.deepEqual(normalizeSearchBounds([240, 30, 260, 45]), {
      kind: "valid",
      bounds: [-120, 30, -100, 45],
    });
    assert.deepEqual(normalizeSearchBounds([-210, -85, 210, 85]), {
      kind: "valid",
      bounds: [-180, -85, 180, 85],
    });
    assert.deepEqual(normalizeSearchBounds([-10, -95, 10, 95]), {
      kind: "valid",
      bounds: [-10, -90, 10, 90],
    });
  });

  it("identifies antimeridian crossings in unwrapped and RFC 7946 forms", () => {
    assert.deepEqual(normalizeSearchBounds([170, -20, 190, -10]), {
      kind: "antimeridian",
      bounds: [170, -20, -170, -10],
    });
    assert.deepEqual(normalizeSearchBounds([170, -20, -170, -10]), {
      kind: "antimeridian",
      bounds: [170, -20, -170, -10],
    });
  });

  it("rejects missing, non-finite, zero-area, or inverted extents", () => {
    for (const bad of [
      null,
      undefined,
      [],
      [0, 0, 1],
      [Number.NaN, 0, 10, 10],
      [0, 10, 10, 10],
      [0, 20, 10, 10],
      [10, 0, 10, 10],
      [200, 0, 190, 10],
    ]) {
      assert.deepEqual(normalizeSearchBounds(bad), { kind: "invalid" });
    }
  });

  it("tests box and match intersections across normal and antimeridian boxes", () => {
    const knoxville: [number, number, number, number] = [-84.5, 35.8, -83.5, 36.2];
    assert.equal(
      isGeocodeMatchInBounds(
        { lat: 35.96, lon: -83.92, displayName: "Knoxville", score: null },
        knoxville,
      ),
      true,
    );
    assert.equal(
      isGeocodeMatchInBounds(
        { lat: 40.71, lon: -74.01, displayName: "New York", score: null },
        knoxville,
      ),
      false,
    );
    // An area whose bbox overlaps Knoxville is kept even if its centroid is outside.
    assert.equal(
      isGeocodeMatchInBounds(
        {
          lat: 36.16,
          lon: -86.78,
          displayName: "Tennessee",
          score: null,
          bbox: [-90.31, 34.98, -81.65, 36.68],
        },
        knoxville,
      ),
      true,
    );
    // Antimeridian intersection on both sides of 180 degrees.
    const fiji: [number, number, number, number] = [170, -20, -170, -10];
    assert.equal(geocodeBboxesIntersect([178, -18, 178, -18], fiji), true);
    assert.equal(geocodeBboxesIntersect([-175, -15, -175, -15], fiji), true);
    assert.equal(geocodeBboxesIntersect([0, -15, 0, -15], fiji), false);
    assert.equal(geocodeBboxesIntersect([179, -18, 181, -18], fiji), true);
    // +180 and -180 represent the same meridian boundary.
    assert.equal(geocodeBboxesIntersect([180, 0, 180, 0], [-180, -1, -170, 1]), true);
    assert.equal(geocodeBboxesIntersect([-180, 0, -180, 0], [170, -1, 180, 1]), true);
    assert.equal(geocodeBboxesIntersect([180, 5, 180, 5], [-180, -1, -170, 1]), false);
  });
});

describe("provider spatial extent filtering", () => {
  const knoxville: [number, number, number, number] = [-84.5, 35.8, -83.5, 36.2];

  it("reports supportsBoundsFilter accurately across all registered providers", () => {
    const expected: Record<string, boolean> = {
      nominatim: true,
      pelias: true,
      arcgis: true,
      "arcgis-locator": true,
      mapbox: true,
      google: false,
      cartociudad: false,
      mapricot: false,
      tianditu: false,
      none: false,
    };
    for (const provider of GEOCODING_PROVIDERS) {
      assert.equal(
        provider.supportsBoundsFilter,
        expected[provider.id],
        `unexpected supportsBoundsFilter for ${provider.id}`,
      );
      assert.equal(
        geocoderSupportsBoundsFilter(resolveGeocoderConfig({ providerId: provider.id })),
        expected[provider.id],
      );
    }
  });

  it("adds viewbox and bounded=1 for Nominatim only when bounds are valid", () => {
    const provider = getGeocodingProvider("nominatim");
    const config = resolveGeocoderConfig({ providerId: "nominatim" });
    const filtered = new URL(provider.buildForwardUrl(config, "coffee", { bounds: knoxville }));
    assert.equal(filtered.searchParams.get("viewbox"), "-84.5,35.8,-83.5,36.2");
    assert.equal(filtered.searchParams.get("bounded"), "1");

    const unfiltered = new URL(provider.buildForwardUrl(config, "coffee", {}));
    assert.equal(unfiltered.searchParams.get("viewbox"), null);
    assert.equal(unfiltered.searchParams.get("bounded"), null);

    const antimeridian = new URL(
      provider.buildForwardUrl(config, "suva", { bounds: [170, -20, -170, -10] }),
    );
    assert.equal(antimeridian.searchParams.get("viewbox"), null);
    assert.equal(antimeridian.searchParams.get("bounded"), null);
  });

  it("adds boundary.rect.* parameters for Pelias", () => {
    const provider = getGeocodingProvider("pelias");
    const config = resolveGeocoderConfig({ providerId: "pelias" });
    const url = new URL(provider.buildForwardUrl(config, "coffee", { bounds: knoxville }));
    assert.equal(url.searchParams.get("boundary.rect.min_lon"), "-84.5");
    assert.equal(url.searchParams.get("boundary.rect.min_lat"), "35.8");
    assert.equal(url.searchParams.get("boundary.rect.max_lon"), "-83.5");
    assert.equal(url.searchParams.get("boundary.rect.max_lat"), "36.2");
  });

  it("adds searchExtent for ArcGIS World Geocoder and WGS 84 JSON envelope for org locators", () => {
    const worldProvider = getGeocodingProvider("arcgis");
    const worldConfig = resolveGeocoderConfig({
      providerId: "arcgis",
      apiKeys: { arcgis: "tok" },
    });
    const worldUrl = new URL(
      worldProvider.buildForwardUrl(worldConfig, "coffee", { bounds: knoxville }),
    );
    assert.equal(worldUrl.searchParams.get("searchExtent"), "-84.5,35.8,-83.5,36.2");

    const locator = {
      id: "loc-1",
      name: "City Locator",
      url: "https://gis.example.org/arcgis/rest/services/City/GeocodeServer",
      singleLineField: "SingleLine",
      addressFields: ["Address", "City", "searchExtent"],
      suggest: true,
    };
    const locatorProvider = getGeocodingProvider("arcgis-locator");
    const locatorConfig = resolveGeocoderConfig({
      providerId: "arcgis-locator",
      locators: [locator],
      locatorId: "loc-1",
    });
    const locatorUrl = new URL(
      locatorProvider.buildForwardUrl(locatorConfig, "coffee", { bounds: knoxville }),
    );
    assert.deepEqual(JSON.parse(locatorUrl.searchParams.get("searchExtent") ?? "{}"), {
      xmin: -84.5,
      ymin: 35.8,
      xmax: -83.5,
      ymax: 36.2,
      spatialReference: { wkid: 4326 },
    });
    // Reserved parameter name cannot be overwritten by a structured field.
    assert.deepEqual(
      sanitizeArcGISStructuredFields(locator, { Address: "100 Main", searchExtent: "0,0,1,1" }),
      { Address: "100 Main" },
    );
  });

  it("adds bbox for Mapbox and leaves unsupported providers without bbox params", () => {
    const mapbox = getGeocodingProvider("mapbox");
    const mapboxConfig = resolveGeocoderConfig({
      providerId: "mapbox",
      apiKeys: { mapbox: "pk.test" },
    });
    const mapboxUrl = new URL(
      mapbox.buildForwardUrl(mapboxConfig, "coffee", { bounds: knoxville }),
    );
    assert.equal(mapboxUrl.searchParams.get("bbox"), "-84.5,35.8,-83.5,36.2");

    for (const id of ["google", "cartociudad", "mapricot", "tianditu"] as const) {
      const provider = getGeocodingProvider(id);
      const config = resolveGeocoderConfig({ providerId: id });
      const url = new URL(provider.buildForwardUrl(config, "coffee", { bounds: knoxville }));
      assert.equal(url.searchParams.get("bbox"), null);
      assert.equal(url.searchParams.get("viewbox"), null);
      assert.equal(url.searchParams.get("bounds"), null);
      assert.equal(url.searchParams.get("searchExtent"), null);
    }
  });

  it("forwards searchExtent on geocodeSuggest for ArcGIS locators", async () => {
    const urls: string[] = [];
    setGeocodingFetch((input) => {
      urls.push(String(input));
      return Promise.resolve(
        Response.json({
          suggestions: [{ text: "100 Main St, Knoxville", magicKey: "mk-1", isCollection: false }],
        }),
      );
    });
    try {
      const config = resolveGeocoderConfig({
        providerId: "arcgis-locator",
        locators: [
          {
            id: "loc-1",
            name: "City Locator",
            url: "https://gis.example.org/arcgis/rest/services/City/GeocodeServer",
            singleLineField: "SingleLine",
            suggest: true,
          },
        ],
        locatorId: "loc-1",
      });
      const suggestions = await geocodeSuggest("100 Main", { config, bounds: knoxville, limit: 5 });
      assert.equal(suggestions.length, 1);
      const url = new URL(urls[0]);
      assert.deepEqual(JSON.parse(url.searchParams.get("searchExtent") ?? "{}"), {
        xmin: -84.5,
        ymin: 35.8,
        xmax: -83.5,
        ymax: 36.2,
        spatialReference: { wkid: 4326 },
      });
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("drops an out-of-bounds candidate when resolving a magicKey with bounds", async () => {
    setGeocodingFetch(() =>
      Promise.resolve(
        Response.json({
          spatialReference: { wkid: 4326 },
          candidates: [
            {
              address: "100 Main St, New York",
              location: { x: -74.01, y: 40.71 },
              score: 100,
            },
          ],
        }),
      ),
    );
    try {
      const config = resolveGeocoderConfig({
        providerId: "arcgis-locator",
        locators: [
          {
            id: "loc-1",
            name: "City Locator",
            url: "https://gis.example.org/arcgis/rest/services/City/GeocodeServer",
            singleLineField: "SingleLine",
            suggest: true,
          },
        ],
        locatorId: "loc-1",
      });
      const resolved = await geocodeForward("100 Main St", {
        config,
        magicKey: "mk-nyc",
        bounds: knoxville,
        limit: 1,
      });
      assert.deepEqual(resolved, []);
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("filters out-of-bounds matches for supporting providers and keeps unfiltered results for unsupported ones", async () => {
    const urls: string[] = [];
    setGeocodingFetch((input) => {
      urls.push(String(input));
      if (String(input).includes("nominatim")) {
        return Promise.resolve(
          Response.json([
            { lat: "35.96", lon: "-83.92", display_name: "Knoxville Coffee" },
            { lat: "40.71", lon: "-74.01", display_name: "NYC Coffee" },
          ]),
        );
      }
      return Promise.resolve(
        Response.json({
          status: "OK",
          results: [
            {
              formatted_address: "NYC Coffee",
              geometry: { location: { lat: 40.71, lng: -74.01 } },
            },
          ],
        }),
      );
    });
    try {
      const nominatim = resolveGeocoderConfig({ providerId: "nominatim" });
      const filtered = await geocodeForward("coffee", { config: nominatim, bounds: knoxville });
      assert.deepEqual(
        filtered.map((m) => m.displayName),
        ["Knoxville Coffee"],
      );
      assert.equal(new URL(urls[0]).searchParams.get("bounded"), "1");

      // Antimeridian bounds are not sent inverted and do not drop results.
      const antimeridian = await geocodeForward("coffee", {
        config: nominatim,
        bounds: [170, -20, -170, -10],
      });
      assert.equal(antimeridian.length, 2);
      assert.equal(new URL(urls[1]).searchParams.get("viewbox"), null);

      // Unsupported provider does not add bounds or drop matches.
      const google = resolveGeocoderConfig({
        providerId: "google",
        apiKeys: { google: "g-key" },
      });
      const googleMatches = await geocodeForward("coffee", { config: google, bounds: knoxville });
      assert.deepEqual(
        googleMatches.map((m) => m.displayName),
        ["NYC Coffee"],
      );
      assert.equal(new URL(urls[2]).searchParams.get("bounds"), null);
    } finally {
      setGeocodingFetch(null);
    }
  });
});

describe('offline "none" provider, relative endpoints, and localOnly guard', () => {
  it('makes zero network requests for the offline "none" provider', async () => {
    let fetchCalls = 0;
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json([]));
    });
    try {
      const provider = getGeocodingProvider("none");
      assert.equal(provider.id, "none");
      assert.equal(provider.forward, false);
      assert.equal(provider.reverse, false);
      assert.equal(provider.supportsBoundsFilter, false);
      assert.equal(provider.fixedEndpoints, true);

      const config = resolveGeocoderConfig({
        providerId: "none",
        forwardEndpoint: "https://nominatim.openstreetmap.org/search",
      });
      assert.equal(config.forwardEndpoint, "");
      assert.deepEqual(await geocodeForward("Knoxville", { config }), []);
      assert.deepEqual(await geocodeSuggest("Knoxville", { config }), []);
      assert.equal(await geocodeReverse(-83.92, 35.96, { config }), null);
      assert.equal(fetchCalls, 0);
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("supports root-relative proxy endpoints without throttling", () => {
    const forward = buildForwardGeocodeUrl("/api/geocode/search", "Knoxville", { limit: 3 });
    assert.ok(forward.startsWith("/api/geocode/search?"));
    const parsedForward = new URL(forward, "http://localhost");
    assert.equal(parsedForward.searchParams.get("q"), "Knoxville");
    assert.equal(parsedForward.searchParams.get("limit"), "3");

    const reverse = buildReverseGeocodeUrl("/api/geocode/reverse", -83.92, 35.96, { zoom: 14 });
    assert.ok(reverse.startsWith("/api/geocode/reverse?"));
    const parsedReverse = new URL(reverse, "http://localhost");
    assert.equal(parsedReverse.searchParams.get("lat"), "35.96");
    assert.equal(parsedReverse.searchParams.get("lon"), "-83.92");

    assert.equal(shouldThrottle("/api/geocode/search"), false);
    // Protocol-relative URLs and paths normalizing to // are rejected rather than rewritten.
    assert.throws(() => buildForwardGeocodeUrl("//evil.example/search", "Knoxville"), TypeError);
    assert.throws(() => buildForwardGeocodeUrl("/.//evil.example/search", "Knoxville"), TypeError);
    assert.throws(() => buildReverseGeocodeUrl("//evil.example/reverse", -83.92, 35.96), TypeError);
    assert.throws(
      () => buildReverseGeocodeUrl("/.//evil.example/reverse", -83.92, 35.96),
      TypeError,
    );
    assert.equal(shouldThrottle("//nominatim.openstreetmap.org/search"), true);
    assert.equal(shouldThrottle("/.//evil.example/search"), true);
  });

  it("validates local URLs strictly and rejects deceptive hosts or schemes", () => {
    for (const allowed of [
      "/api/geocode/search",
      "http://localhost:8080/search",
      "https://localhost/search",
      "http://127.0.0.1:8000/search",
      "http://[::1]:8000/search",
    ]) {
      assert.equal(isLocalUrl(allowed), true, allowed);
    }
    for (const rejected of [
      "",
      "   ",
      "geocode/search",
      "//evil.example/search",
      "/.//evil.example/search",
      "https://nominatim.openstreetmap.org/search",
      "http://localhost.evil.example/search",
      "http://127.0.0.1.evil.example/search",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "/api/\\evil",
      "/api/\nsearch",
      "/api/\x7fsearch",
    ]) {
      assert.equal(isLocalUrl(rejected), false, rejected);
    }
  });

  it("blocks remote requests and enforces redirect: 'error' in localOnly mode", async () => {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    setGeocodingFetch((input, init) => {
      seen.push({ url: String(input), redirect: init?.redirect });
      return Promise.resolve(
        Response.json([{ lat: "35.96", lon: "-83.92", display_name: "Local Hit" }]),
      );
    });
    try {
      const blockedConfig = resolveGeocoderConfig({
        providerId: "nominatim",
        localOnly: true,
      });
      assert.deepEqual(await geocodeForward("Knoxville", { config: blockedConfig }), []);
      assert.equal(await geocodeReverse(-83.92, 35.96, { config: blockedConfig }), null);
      assert.equal(seen.length, 0);

      const bareRelative = resolveGeocoderConfig({
        providerId: "nominatim",
        forwardEndpoint: "geocode/search",
        localOnly: true,
      });
      assert.deepEqual(await geocodeForward("Knoxville", { config: bareRelative }), []);
      assert.equal(seen.length, 0);

      const allowedRelative = resolveGeocoderConfig({
        providerId: "nominatim",
        forwardEndpoint: "/api/geocode/search",
        localOnly: true,
      });
      const matches = await geocodeForward("Knoxville", { config: allowedRelative });
      assert.equal(matches.length, 1);
      assert.equal(seen.length, 1);
      assert.ok(seen[0].url.startsWith("/api/geocode/search?"));
      assert.equal(seen[0].redirect, "error");

      const allowedIpv6 = resolveGeocoderConfig({
        providerId: "nominatim",
        forwardEndpoint: "http://[::1]:8080/search",
        localOnly: true,
      });
      await geocodeForward("Knoxville", { config: allowedIpv6 });
      assert.equal(seen.length, 2);
      assert.equal(seen[1].redirect, "error");

      // Unsupported reverse providers still throw GeocoderUnsupportedError even in localOnly mode.
      const unsupportedReverse: GeocoderConfig = {
        providerId: "arcgis-locator",
        localOnly: true,
        forwardEndpoint: "http://localhost:8080/GeocodeServer/findAddressCandidates",
        reverseEndpoint: "http://localhost:8080/GeocodeServer/reverseGeocode",
        locator: {
          id: "org-no-reverse",
          name: "Org Locator",
          url: "http://localhost:8080/GeocodeServer",
          reverse: false,
        },
      };
      await assert.rejects(
        geocodeReverse(-83.92, 35.96, { config: unsupportedReverse }),
        GeocoderUnsupportedError,
      );
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("skips locator token auth I/O when localOnly blocks remote locator or remote portal", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    setGeocodingTokenProvider(() => {
      tokenCalls += 1;
      return Promise.resolve("secret-token");
    });
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({ suggestions: [], candidates: [] }));
    });
    try {
      const remoteLocatorConfig = resolveGeocoderConfig({
        providerId: "arcgis-locator",
        localOnly: true,
        locatorId: "remote",
        locators: [
          {
            id: "remote",
            name: "Remote Locator",
            url: "https://geocode.example.org/arcgis/rest/services/Loc/GeocodeServer",
            portalUrl: "https://portal.example.org",
            suggest: true,
            singleLineField: "SingleLine",
          },
        ],
      });
      assert.deepEqual(await geocodeSuggest("Knox", { config: remoteLocatorConfig }), []);
      assert.deepEqual(await geocodeForward("Knox", { config: remoteLocatorConfig }), []);
      assert.equal(await geocodeReverse(-83.92, 35.96, { config: remoteLocatorConfig }), null);
      assert.equal(tokenCalls, 0);
      assert.equal(fetchCalls, 0);

      const localLocatorRemotePortal = resolveGeocoderConfig({
        providerId: "arcgis-locator",
        localOnly: true,
        locatorId: "local-remote-portal",
        locators: [
          {
            id: "local-remote-portal",
            name: "Local Locator",
            url: "https://localhost:6443/arcgis/rest/services/Loc/GeocodeServer",
            portalUrl: "https://www.arcgis.com",
            suggest: true,
            singleLineField: "SingleLine",
          },
        ],
      });
      assert.deepEqual(await geocodeSuggest("Knox", { config: localLocatorRemotePortal }), []);
      assert.equal(tokenCalls, 0);
      assert.equal(fetchCalls, 1);
    } finally {
      setGeocodingTokenProvider(null);
      setGeocodingFetch(null);
    }
  });

  it("blocks remote fetchArcGISLocatorInfo calls and enforces redirect: 'error' in localOnly mode", async () => {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    setGeocodingFetch((input, init) => {
      seen.push({ url: String(input), redirect: init?.redirect });
      return Promise.resolve(
        Response.json({
          singleLineAddressField: { name: "SingleLine" },
          capabilities: "Geocode,ReverseGeocode,Suggest",
        }),
      );
    });
    try {
      await assert.rejects(
        fetchArcGISLocatorInfo(
          "https://geocode.example.org/arcgis/rest/services/Loc/GeocodeServer",
          {
            localOnly: true,
          },
        ),
        GeocoderServiceError,
      );
      assert.equal(seen.length, 0);

      const caps = await fetchArcGISLocatorInfo(
        "http://localhost:6443/arcgis/rest/services/Loc/GeocodeServer",
        { localOnly: true },
      );
      assert.equal(caps.singleLineField, "SingleLine");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].redirect, "error");
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("applies VITE_GEOCODER_LOCAL_ONLY=1 to resolveGeocoderConfig and explicit configs", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    let fetchCalls = 0;
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json([]));
    });
    try {
      g.window = { __GEOLIBRE_RUNTIME_ENV__: { VITE_GEOCODER_LOCAL_ONLY: "1" } };
      const resolved = resolveGeocoderConfig({ providerId: "nominatim" });
      assert.equal(resolved.localOnly, true);

      const explicitConfig: GeocoderConfig = {
        providerId: "nominatim",
        forwardEndpoint: PUBLIC_FORWARD,
        reverseEndpoint: PUBLIC_REVERSE,
      };
      assert.deepEqual(await geocodeForward("Knoxville", { config: explicitConfig }), []);
      assert.equal(await geocodeReverse(-83.92, 35.96, { config: explicitConfig }), null);
      await assert.rejects(
        fetchArcGISLocatorInfo(
          "https://geocode.example.org/arcgis/rest/services/Loc/GeocodeServer",
        ),
        GeocoderServiceError,
      );
      assert.equal(fetchCalls, 0);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      setGeocodingFetch(null);
    }
  });

  it("round-trips geocoding.localOnly through project normalization", () => {
    const offline = createEmptyProject();
    offline.preferences.geocoding = {
      providerId: "none",
      localOnly: true,
      apiKeys: {},
    };
    const roundTripped = parseProject(serializeProject(offline));
    assert.equal(roundTripped.preferences.geocoding.providerId, "none");
    assert.equal(roundTripped.preferences.geocoding.localOnly, true);

    const online = createEmptyProject();
    online.preferences.geocoding = {
      providerId: "nominatim",
      localOnly: false,
      apiKeys: {},
    };
    const normal = parseProject(serializeProject(online));
    assert.equal("localOnly" in normal.preferences.geocoding, false);
  });

  it("keeps local-only mode decoupled from __NO_EXTERNAL_CDN__", async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = g.__NO_EXTERNAL_CDN__;
    let fetchCalls = 0;
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json([]));
    });
    try {
      g.__NO_EXTERNAL_CDN__ = true;
      assert.equal(localOnlyEnabled(false), false);
      assert.equal(localOnlyEnabled(undefined), false);
      assert.equal(localOnlyEnabled(true), true);
      const config = resolveGeocoderConfig({ providerId: "nominatim" });
      assert.deepEqual(await geocodeForward("Knoxville", { config }), []);
      assert.equal(fetchCalls, 1);
    } finally {
      if (prev === undefined) delete g.__NO_EXTERNAL_CDN__;
      else g.__NO_EXTERNAL_CDN__ = prev;
      setGeocodingFetch(null);
    }
  });
});

// --- Tianditu provider tests ----------------------------------------------

describe("Tianditu provider", () => {
  const provider = getGeocodingProvider("tianditu");
  const config: GeocoderConfig = resolveGeocoderConfig({
    providerId: "tianditu",
    apiKeys: { tianditu: "tdt-test-key" },
  });

  it("is registered with expected metadata", () => {
    assert.equal(provider.id, "tianditu");
    assert.equal(provider.label, "Tianditu (天地图)");
    assert.equal(provider.forward, true);
    assert.equal(provider.reverse, true);
    assert.equal(provider.supportsBoundsFilter, false);
    assert.equal(provider.requiresApiKey, true);
    assert.equal(provider.acceptsApiKey, true);
    assert.equal(provider.browserCorsRestricted, undefined);
    assert.equal(provider.defaultForwardEndpoint, "https://api.tianditu.gov.cn/geocoder");
    assert.equal(provider.defaultReverseEndpoint, "https://api.tianditu.gov.cn/geocoder");
    assert.equal(
      geocoderNeedsApiKey(resolveGeocoderConfig({ providerId: "tianditu", apiKeys: {} })),
      true,
    );
  });

  it("builds forward and reverse URLs for both default and root-relative proxy endpoints", () => {
    const forward = new URL(provider.buildForwardUrl(config, "北京市海淀区莲花池西路28号", {}));
    assert.equal(forward.origin, "https://api.tianditu.gov.cn");
    assert.equal(forward.pathname, "/geocoder");
    assert.deepEqual(JSON.parse(forward.searchParams.get("ds") ?? "{}"), {
      keyWord: "北京市海淀区莲花池西路28号",
    });
    assert.equal(forward.searchParams.get("tk"), "tdt-test-key");

    const reverse = new URL(provider.buildReverseUrl(config, 116.37304, 39.92594, {}));
    assert.equal(reverse.origin, "https://api.tianditu.gov.cn");
    assert.equal(reverse.pathname, "/geocoder");
    assert.equal(reverse.searchParams.get("type"), "geocode");
    assert.deepEqual(JSON.parse(reverse.searchParams.get("postStr") ?? "{}"), {
      lon: 116.37304,
      lat: 39.92594,
      ver: 1,
    });
    assert.equal(reverse.searchParams.get("tk"), "tdt-test-key");

    const proxyConfig = resolveGeocoderConfig({
      providerId: "tianditu",
      forwardEndpoint: "/api/tianditu/geocoder",
      reverseEndpoint: "/api/tianditu/geocoder",
      apiKeys: { tianditu: "  tdt-key  " },
    });
    const proxyForward = provider.buildForwardUrl(proxyConfig, "天安门", {});
    assert.ok(proxyForward.startsWith("/api/tianditu/geocoder?"));
    const parsedProxy = new URL(proxyForward, "http://localhost");
    assert.equal(parsedProxy.searchParams.get("tk"), "tdt-key");
  });

  it("parses forward results with string or numeric coordinates and handles empty answers", () => {
    const matches = provider.parseForward({
      status: "0",
      msg: "ok",
      location: {
        lon: "116.32298",
        lat: "39.89342",
        level: "地名地址",
        score: 100,
        keyWord: "北京市海淀区莲花池西路28号",
      },
    });
    assert.deepEqual(matches, [
      {
        lat: 39.89342,
        lon: 116.32298,
        displayName: "北京市海淀区莲花池西路28号",
        score: 100,
        attributes: { level: "地名地址" },
      },
    ]);

    // Falls back to formatted coordinates rather than substituting match
    // category `level`, keeping `level` in attributes, and accepts numeric coords.
    const withoutName = provider.parseForward({
      status: "0",
      msg: "ok",
      location: { lon: 116.39127, lat: 39.90621, level: "兴趣点" },
    });
    assert.deepEqual(withoutName, [
      {
        lat: 39.90621,
        lon: 116.39127,
        displayName: "39.90621, 116.39127",
        score: null,
        attributes: { level: "兴趣点" },
      },
    ]);

    // Status "101" is Tianditu's "no match" response.
    assert.deepEqual(provider.parseForward({ status: "101", msg: "无结果" }), []);
    assert.deepEqual(provider.parseForward(null), []);
    assert.deepEqual(provider.parseForward([]), []);
    assert.deepEqual(
      provider.parseForward({ status: "0", location: { lon: null, lat: null } }),
      [],
    );
    assert.deepEqual(provider.parseForward({ status: "0", location: { lon: 200, lat: 39.9 } }), []);
  });

  it("parses reverse results and falls back to addressComponent when formatted_address is blank", () => {
    const result = provider.parseReverse({
      status: "0",
      msg: "ok",
      result: {
        formatted_address: "北京市西城区西什库大街31号院",
        location: { lon: 116.37304, lat: 39.92594 },
        addressComponent: {
          nation: "中国",
          province: "北京市",
          city: "北京市",
          county: "西城区",
          town: "",
          road: "大红罗厂街",
          poi: "北京市西城区人民政府",
          poi_distance: 12,
        },
      },
    });
    assert.ok(result);
    assert.equal(result.displayName, "北京市西城区西什库大街31号院");
    assert.equal(result.parts.province, "北京市");
    assert.equal(result.parts.county, "西城区");
    assert.equal(result.parts.poi_distance, "12");
    assert.equal("town" in result.parts, false);

    // Fallback deduplicates repeated municipality names (province === city).
    const fallback = provider.parseReverse({
      status: "0",
      msg: "ok",
      result: {
        formatted_address: "  ",
        addressComponent: {
          province: "北京市",
          city: "北京市",
          county: "东城区",
          road: "东长安街",
        },
      },
    });
    assert.equal(fallback?.displayName, "北京市东城区东长安街");

    assert.equal(provider.parseReverse({ status: "101", msg: "无结果" }), null);
    assert.equal(provider.parseReverse({ status: "0", result: {} }), null);
  });

  it("raises GeocoderServiceError for auth, quota, and generic service errors", () => {
    assert.throws(
      () => provider.parseForward({ status: "1", msg: "非法Key" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isAuthError,
    );
    assert.throws(
      () => provider.parseReverse({ code: 401, msg: "key invalid" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isAuthError,
    );
    assert.throws(
      () => provider.parseForward({ status: "1", msg: "调用配额超限" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isRetryable,
    );
    assert.throws(
      () => provider.parseForward({ msg: "非法Key" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isAuthError,
    );
    assert.throws(
      () => provider.parseReverse({ msg: "调用配额超限" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isRetryable,
    );
    // Quota/rate-limit messages mentioning tk or 密钥 must map to retryable 429, not 401.
    assert.throws(
      () => provider.parseForward({ status: "1", msg: "密钥调用频率超限" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isRetryable && !err.isAuthError,
    );
    assert.throws(
      () => provider.parseForward({ status: "1", msg: "该tk已限流" }),
      (err: unknown) => err instanceof GeocoderServiceError && err.isRetryable && !err.isAuthError,
    );
    assert.throws(
      () => provider.parseForward({ status: "404", msg: "参数错误" }),
      (err: unknown) => err instanceof GeocoderServiceError && !err.isAuthError && !err.isRetryable,
    );
    // Generic parameter errors must not be misclassified as auth failures, and
    // an error message without status/code or payload still raises.
    assert.throws(
      () => provider.parseForward({ status: "1", msg: "invalid parameter: keyWord too long" }),
      (err: unknown) => err instanceof GeocoderServiceError && !err.isAuthError && !err.isRetryable,
    );
    assert.throws(
      () => provider.parseForward({ msg: "参数错误" }),
      (err: unknown) => err instanceof GeocoderServiceError && !err.isAuthError && !err.isRetryable,
    );
  });

  it("executes forward and reverse requests end-to-end through geocodeForward/geocodeReverse", async () => {
    const seen: URL[] = [];
    setGeocodingFetch((input) => {
      const url = new URL(String(input));
      seen.push(url);
      if (url.searchParams.get("type") === "geocode") {
        return Promise.resolve(
          Response.json({
            status: "0",
            msg: "ok",
            result: {
              formatted_address: "北京市东城区天安门广场",
              addressComponent: { province: "北京市", county: "东城区" },
            },
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          status: "0",
          msg: "ok",
          location: { lon: "116.39127", lat: "39.90621", keyWord: "天安门", score: 100 },
        }),
      );
    });
    try {
      const matches = await geocodeForward("天安门", { config });
      assert.equal(matches.length, 1);
      assert.equal(matches[0]?.displayName, "天安门");
      assert.deepEqual([matches[0]?.lon, matches[0]?.lat], [116.39127, 39.90621]);

      const reverse = await geocodeReverse(116.39127, 39.90621, { config });
      assert.equal(reverse?.displayName, "北京市东城区天安门广场");
      assert.equal(seen.length, 2);
      assert.equal(seen[0]?.searchParams.get("tk"), "tdt-test-key");
      assert.equal(seen[1]?.searchParams.get("tk"), "tdt-test-key");
    } finally {
      setGeocodingFetch(null);
    }
  });
});
