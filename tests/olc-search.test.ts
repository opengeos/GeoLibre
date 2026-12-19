import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import {
  decodeOlc,
  encodeOlc,
  isFullOlc,
  isShortOlc,
  isValidOlc,
  recoverNearestOlc,
  setGeocodingFetch,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { Geometry } from "geojson";
import { coordinateTargetFromSearch } from "../apps/geolibre-desktop/src/lib/coordinate-url";
import { parseOlcCell } from "../apps/geolibre-desktop/src/lib/olc-search";

const { LayerPanelPlaceSearch } =
  await import("../apps/geolibre-desktop/src/components/panels/LayerPanelPlaceSearch");

describe("Open Location Code (Plus Code) codec", () => {
  it("matches official Google OLC encoding and decoding vectors", () => {
    // Null Island (0, 0)
    assert.equal(encodeOlc(0, 0, 10), "6FG22222+22");
    const nullIsland = decodeOlc("6FG22222+22");
    assert.ok(Math.abs(nullIsland.latitudeCenter - 0.0000625) < 1e-6);
    assert.ok(Math.abs(nullIsland.longitudeCenter - 0.0000625) < 1e-6);
    assert.equal(nullIsland.codeLength, 10);

    // Googleplex, Mountain View, CA (37.4220656, -122.0840897) -> 849VCWC8+R9
    assert.equal(encodeOlc(37.4220656, -122.0840897, 10), "849VCWC8+R9");
    const gplex = decodeOlc("849VCWC8+R9");
    assert.ok(gplex.latitudeLo <= 37.4220656 && 37.4220656 <= gplex.latitudeHi);
    assert.ok(gplex.longitudeLo <= -122.0840897 && -122.0840897 <= gplex.longitudeHi);

    // Zurich (47.36559, 8.524997) -> 8FVC9G8F+6X
    assert.equal(encodeOlc(47.36559, 8.524997, 10), "8FVC9G8F+6X");
    // Tokyo Tower (35.65858, 139.74543) -> 8Q7XMP5W+C5
    assert.equal(encodeOlc(35.65858, 139.74543, 10), "8Q7XMP5W+C5");
  });

  it("supports padded coarse codes (2..8) and high-precision grid codes (11..15)", () => {
    for (const length of [2, 4, 6, 8, 10, 11, 12, 13, 14, 15]) {
      const code = encodeOlc(37.4220656, -122.0840897, length);
      assert.ok(isFullOlc(code), `expected full OLC for length ${length}: ${code}`);
      const area = decodeOlc(code);
      assert.equal(area.codeLength, length);
      assert.ok(area.latitudeLo <= 37.4220656 && 37.4220656 <= area.latitudeHi);
      assert.ok(area.longitudeLo <= -122.0840897 && -122.0840897 <= area.longitudeHi);
    }

    assert.equal(encodeOlc(37.4220656, -122.0840897, 4), "849V0000+");
    // Official Google OLC pole/antimeridian boundary vectors:
    assert.equal(encodeOlc(90, 180, 10), "C2X2X2X2+X2");
    assert.equal(encodeOlc(-90, -180, 10), "22222222+22");
    // Constant-time longitude normalization must handle huge finite longitudes accurately.
    assert.equal(encodeOlc(0, 540, 10), encodeOlc(0, 180, 10));
    assert.equal(encodeOlc(0, 1e20, 10), encodeOlc(0, -80, 10));
    assert.equal(encodeOlc(0, -1e20, 10), encodeOlc(0, 80, 10));
  });

  it("validates syntax strictly and rejects malformed codes", () => {
    for (const validFull of [
      "849VCWC8+R9",
      "849vCwc8+r9",
      "849V0000+",
      "849VCWC8+R94",
      "849VCWC8+R922222", // exact 15-digit spec maximum
    ]) {
      assert.equal(isValidOlc(validFull), true, validFull);
      assert.equal(isFullOlc(validFull), true, validFull);
      assert.equal(isShortOlc(validFull), false, validFull);
    }
    for (const validShort of ["CWC8+R9", "C8+R9", "+R9", "CWC8+R94", "CWC8+"]) {
      assert.equal(isValidOlc(validShort), true, validShort);
      assert.equal(isShortOlc(validShort), true, validShort);
      assert.equal(isFullOlc(validShort), false, validShort);
    }
    for (const invalid of [
      "",
      "+",
      "849VCWC8+R",
      "849VCWC8++R9",
      "849VCWC+R9",
      "849V0000+R9",
      "00000000+",
      "849V0C00+",
      "849VCWC8+R1", // '1' is not in OLC alphabet
      "W49VCWC8+R9", // latitude > 90°
      "849VCWC8+R9222222", // > 15 digits
      "849VCWC8+R9ABCDEFGHI", // > 15 digits
    ]) {
      assert.equal(isFullOlc(invalid), false, `should not be full OLC: ${invalid}`);
    }
    assert.equal(isShortOlc("CWC8+R9222222"), false, "short code recovering past 15 digits");
    assert.throws(() => decodeOlc("CWC8+R9"));
    assert.throws(() => encodeOlc(0, 0, 3));
  });

  it("recovers short Plus Codes around San Francisco and Tokyo reference coordinates", () => {
    assert.equal(recoverNearestOlc("CWC8+R9", 37.42, -122.08), "849VCWC8+R9");
    assert.equal(recoverNearestOlc("+R9", 37.422, -122.084), "849VCWC8+R9");
    assert.equal(recoverNearestOlc("MP5W+C5", 35.66, 139.75), "8Q7XMP5W+C5");
    // Boundary crossing: reference just north of a 1° boundary recovers the nearer southern cell.
    assert.equal(recoverNearestOlc("XX22+22", 38.01, -122.08), "849VXX22+22");
    // Full code passed to recoverNearestOlc returns itself uppercased.
    assert.equal(recoverNearestOlc("849vcwc8+r9", 0, 0), "849VCWC8+R9");
  });
});

describe("parseOlcCell", () => {
  it("resolves full codes, optional OLC: prefix, and short codes using [lon, lat] reference", () => {
    const full = parseOlcCell("  849vcwc8+r9 ");
    assert.ok(full);
    assert.equal(full.code, "849VCWC8+R9");
    assert.equal(full.wasShort, false);
    assert.equal(full.codeLength, 10);
    assert.equal(full.boundary.length, 5);
    assert.deepEqual(full.boundary[0], full.boundary[4]);
    assert.equal(full.bbox[0], full.boundary[0][0]);
    assert.equal(full.bbox[1], full.boundary[0][1]);
    assert.equal(full.bbox[2], full.boundary[2][0]);
    assert.equal(full.bbox[3], full.boundary[2][1]);

    const prefixed = parseOlcCell("OLC: 849VCWC8+R9");
    assert.equal(prefixed?.code, "849VCWC8+R9");

    // Reference center is `[lon, lat]`.
    const recovered = parseOlcCell("CWC8+R9", [-122.08, 37.42]);
    assert.ok(recovered);
    assert.equal(recovered.code, "849VCWC8+R9");
    assert.equal(recovered.wasShort, true);

    // Unwrapped world-copy longitude (-122.08 + 360 = 237.92) still resolves short codes.
    const wrapped = parseOlcCell("CWC8+R9", [237.92, 37.42]);
    assert.ok(wrapped);
    assert.equal(wrapped.code, "849VCWC8+R9");
  });

  it("rejects short codes without a reference center and locality-suffixed queries", () => {
    assert.equal(parseOlcCell("CWC8+R9"), null);
    assert.equal(parseOlcCell("CWC8+R9", null), null);
    assert.equal(parseOlcCell("CWC8+R9 Mountain View", [-122.08, 37.42]), null);
    assert.equal(parseOlcCell("849VCWC8+R9 California", [-122.08, 37.42]), null);
    assert.equal(parseOlcCell("San Francisco", [-122.42, 37.77]), null);
    assert.equal(parseOlcCell("37.422, -122.084", [-122.08, 37.42]), null);
  });
});

describe("coordinateTargetFromSearch — ?olc= links", () => {
  it("resolves encoded and unencoded full OLC links, padded codes, and explicit zoom", () => {
    const encoded = coordinateTargetFromSearch("?olc=849VCWC8%2BR9");
    assert.ok(encoded);
    assert.ok(Math.abs(encoded.center[0] - -122.0840625) < 1e-4);
    assert.ok(Math.abs(encoded.center[1] - 37.4220625) < 1e-4);
    assert.ok(encoded.zoom >= 15 && encoded.zoom <= 18);

    const unencoded = coordinateTargetFromSearch("?olc=849VCWC8+R9&zoom=17");
    assert.ok(unencoded);
    assert.deepEqual(unencoded.center, encoded.center);
    assert.equal(unencoded.zoom, 17);

    const padded = coordinateTargetFromSearch("?olc=849V0000+");
    assert.ok(padded);
    assert.ok(Math.abs(padded.center[0] - -122.5) < 1e-6);
    assert.ok(Math.abs(padded.center[1] - 37.5) < 1e-6);
    assert.ok(padded.zoom >= 4 && padded.zoom <= 10);
  });

  it("resolves short ?olc= links (including ?olc=+R9) when lat/lon reference is supplied", () => {
    const shortMid = coordinateTargetFromSearch("?olc=CWC8+R9&lat=37.42&lon=-122.08");
    const full = coordinateTargetFromSearch("?olc=849VCWC8%2BR9");
    assert.ok(shortMid && full);
    assert.deepEqual(shortMid, full);

    const leadingPlus = coordinateTargetFromSearch("?olc=+R9&lat=37.422&lon=-122.084");
    assert.ok(leadingPlus);
    assert.deepEqual(leadingPlus, full);

    const trailingShortUnencoded = coordinateTargetFromSearch("?olc=CWC8+&lat=37.42&lon=-122.08");
    const trailingShortEncoded = coordinateTargetFromSearch("?olc=CWC8%2B&lat=37.42&lon=-122.08");
    assert.ok(trailingShortUnencoded && trailingShortEncoded);
    assert.deepEqual(trailingShortUnencoded, trailingShortEncoded);
  });

  it("rejects malformed ?olc= values, invalid zoom, and short codes without lat/lon", () => {
    for (const query of [
      "?olc=",
      "?olc=not-a-code",
      "?olc=CWC8+R9",
      "?olc=849VCWC8+R9&zoom=25",
      "?olc=849VCWC8+R9&zoom=-1",
    ]) {
      assert.equal(coordinateTargetFromSearch(query), null, query);
    }
  });
});

describe("LayerPanelPlaceSearch — Open Location Code (Plus Code) short-circuit", () => {
  afterEach(() => {
    setGeocodingFetch(null);
  });

  function createMockEngine(kind: "maplibre" | "cesium" = "maplibre") {
    let readViewCalls = 0;
    const shownGeometries: Geometry[] = [];
    const fitBoundsCalls: [number, number, number, number][] = [];
    const flyToCalls: { center: [number, number]; zoom?: number }[] = [];
    const engine = {
      kind,
      readView: () => {
        readViewCalls += 1;
        return { center: [0, 0] as [number, number], zoom: 10, bearing: 0, pitch: 0 };
      },
      fitBounds: (bbox: [number, number, number, number]) => {
        fitBoundsCalls.push(bbox);
      },
      flyTo: (opts: { center: [number, number]; zoom?: number }) => {
        flyToCalls.push(opts);
      },
      showSearchResult: (geometry: Geometry) => {
        shownGeometries.push(geometry);
        return () => {};
      },
      highlightFeature: () => {},
    } as unknown as MapEngine;

    return {
      ref: { current: engine },
      getReadViewCalls: () => readViewCalls,
      shownGeometries,
      fitBoundsCalls,
      flyToCalls,
    };
  }

  it("resolves full and short Plus Codes locally without geocoder fetch or engine.readView()", async () => {
    let fetchCalls = 0;
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json([]));
    });

    useAppStore.setState((state) => ({
      mapView: { ...state.mapView, center: [-122.08, 37.42] },
      layers: [],
    }));

    const engine = createMockEngine("maplibre");
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "CWC8+R9" } });

    const option = await waitFor(() => screen.getByRole("option"));
    assert.equal(option.textContent, "Go to Plus Code 849VCWC8+R9");
    assert.equal(fetchCalls, 0);
    assert.equal(engine.getReadViewCalls(), 0);

    fireEvent.mouseDown(option);
    assert.equal(engine.shownGeometries.length, 1);
    assert.equal(engine.shownGeometries[0].type, "Polygon");
    assert.equal(engine.fitBoundsCalls.length, 1);
    assert.equal(engine.flyToCalls.length, 0);
  });

  it("delegates fine Plus Code framing to engine.fitBounds without engine-kind branching", async () => {
    setGeocodingFetch(() => Promise.resolve(Response.json([])));
    useAppStore.setState((state) => ({
      mapView: { ...state.mapView, center: [-122.08, 37.42] },
      layers: [],
    }));

    const engine = createMockEngine("cesium");
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "849VCWC8+R94" } });

    const option = await waitFor(() => screen.getByRole("option"));
    assert.equal(option.textContent, "Go to Plus Code 849VCWC8+R94");

    fireEvent.mouseDown(option);
    assert.equal(engine.shownGeometries.length, 1);
    assert.equal(engine.shownGeometries[0].type, "Polygon");
    assert.equal(engine.fitBoundsCalls.length, 1);
    assert.equal(engine.flyToCalls.length, 0);
  });
});
