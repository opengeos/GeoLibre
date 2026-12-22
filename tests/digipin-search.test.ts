import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { setGeocodingFetch } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { Geometry } from "geojson";
import { coordinateTargetFromSearch } from "../apps/geolibre-desktop/src/lib/coordinate-url";
import { parseDigipinCell } from "../apps/geolibre-desktop/src/lib/digipin-search";

const { LayerPanelPlaceSearch } =
  await import("../apps/geolibre-desktop/src/components/panels/LayerPanelPlaceSearch");

describe("parseDigipinCell", () => {
  it("resolves canonical and display-formatted full codes", () => {
    for (const input of ["39J49LL8T4", "digipin: 39j49ll8t4", "39J-49L-L8T4", "39J 49L L8T4"]) {
      const cell = parseDigipinCell(input);
      assert.ok(cell, input);
      assert.equal(cell.code, "39J49LL8T4");
      assert.equal(cell.level, 10);
      assert.deepEqual(cell.boundary[0], cell.boundary[4]);
      assert.ok(cell.bbox[0] <= 77.213033 && 77.213033 <= cell.bbox[2]);
      assert.ok(cell.bbox[1] <= 28.622788 && 28.622788 <= cell.bbox[3]);
    }
  });

  it("rejects partial, beta-alphabet, out-of-shape, and locality-suffixed input", () => {
    for (const input of [
      "",
      "39J49LL8T",
      "39J49LL8T44",
      "39G49LL8T4",
      "39J49LL8T4 Delhi",
      "39J--49L-L8T4",
      "849VCWC8+R9",
    ]) {
      assert.equal(parseDigipinCell(input), null, input);
    }
  });
});

describe("coordinateTargetFromSearch — ?digipin= links", () => {
  it("resolves a DIGIPIN center with derived or explicit zoom", () => {
    const derived = coordinateTargetFromSearch("?digipin=39J49LL8T4");
    assert.ok(derived);
    assert.ok(Math.abs(derived.center[0] - 77.213033) < 0.0001);
    assert.ok(Math.abs(derived.center[1] - 28.622788) < 0.0001);
    assert.ok(derived.zoom >= 15 && derived.zoom <= 18);

    assert.equal(coordinateTargetFromSearch("?digipin=39J49LL8T4&zoom=17")?.zoom, 17);
    assert.equal(coordinateTargetFromSearch("?digipin=invalid"), null);
    assert.equal(coordinateTargetFromSearch("?digipin=39J49LL8T4&zoom=25"), null);
  });
});

describe("LayerPanelPlaceSearch — DIGIPIN short-circuit", () => {
  afterEach(() => setGeocodingFetch(null));

  it("resolves locally, outlines the cell, and never calls the geocoder", async () => {
    let fetchCalls = 0;
    setGeocodingFetch(() => {
      fetchCalls += 1;
      return Promise.resolve(Response.json([]));
    });
    useAppStore.setState((state) => ({
      mapView: { ...state.mapView, center: [77.21, 28.62] },
      layers: [],
    }));

    const shown: Geometry[] = [];
    const fitted: [number, number, number, number][] = [];
    const engine = {
      kind: "maplibre",
      readView: () => ({ center: [77.21, 28.62], zoom: 10, bearing: 0, pitch: 0 }),
      fitBounds: (bbox: [number, number, number, number]) => fitted.push(bbox),
      showSearchResult: (geometry: Geometry) => {
        shown.push(geometry);
        return () => {};
      },
      highlightFeature: () => {},
    } as unknown as MapEngine;

    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: { current: engine } }));
    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "39J49LL8T4" } });

    const option = await waitFor(() => screen.getByRole("option"));
    assert.equal(option.textContent, "Go to DIGIPIN 39J49LL8T4");
    assert.equal(fetchCalls, 0);
    fireEvent.mouseDown(option);
    assert.equal(shown[0]?.type, "Polygon");
    assert.equal(fitted.length, 1);
  });
});
