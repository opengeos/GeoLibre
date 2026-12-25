import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { setGeocodingFetch } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { LayerPanelPlaceSearch } =
  await import("../apps/geolibre-desktop/src/components/panels/LayerPanelPlaceSearch");
const { setH3ModuleLoader } = await import("../apps/geolibre-desktop/src/lib/h3-search");

const KNOXVILLE_BBOX: [number, number, number, number] = [-84.5, 35.8, -83.5, 36.2];
const SEATTLE_BBOX: [number, number, number, number] = [-122.5, 47.4, -122.1, 47.8];
const FAST_ENDPOINT = "https://geocoder.example.org/search";

function mockEngine(initialBbox: [number, number, number, number] | undefined) {
  let currentBbox = initialBbox;
  let readViewCalls = 0;
  const idleListeners = new Set<() => void>();
  const engine = {
    kind: "maplibre",
    readView: () => {
      readViewCalls += 1;
      return {
        center: [0, 0] as [number, number],
        zoom: 10,
        bearing: 0,
        pitch: 0,
        ...(currentBbox ? { bbox: currentBbox } : {}),
      };
    },
    onCameraIdle: (listener: () => void) => {
      idleListeners.add(listener);
      return () => {
        idleListeners.delete(listener);
      };
    },
    fitBounds: () => {},
    flyTo: () => {},
    showSearchResult: () => () => {},
    highlightFeature: () => {},
  } as unknown as MapEngine;
  return {
    ref: { current: engine },
    getReadViewCalls: () => readViewCalls,
    resetReadViewCalls: () => {
      readViewCalls = 0;
    },
    emitCameraIdle: () => {
      for (const listener of idleListeners) listener();
    },
    setBbox(next: [number, number, number, number] | undefined) {
      currentBbox = next;
    },
  };
}

describe("LayerPanelPlaceSearch map-area filter", () => {
  afterEach(() => {
    setGeocodingFetch(null);
  });

  it("defaults off and re-queries places and local features when toggled on", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      const url = String(input);
      requestedUrls.push(url);
      const parsed = new URL(url);
      if (parsed.searchParams.get("bounded") === "1") {
        return Promise.resolve(
          Response.json([
            { lat: "35.96", lon: "-83.92", display_name: "Knoxville Coffee Roasters" },
          ]),
        );
      }
      return Promise.resolve(
        Response.json([{ lat: "40.71", lon: "-74.01", display_name: "New York Coffee House" }]),
      );
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
      layers: [
        geojsonLayer({
          id: "sites",
          name: "Sites",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                id: "in-area",
                properties: { name: "Coffee Depot Knoxville" },
                geometry: { type: "Point", coordinates: [-83.92, 35.96] },
              },
              {
                type: "Feature",
                id: "out-area",
                properties: { name: "Coffee Depot NYC" },
                geometry: { type: "Point", coordinates: [-74.01, 40.71] },
              },
            ],
          },
        }),
      ],
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    const toggle = screen.getByRole("button", { name: "Current map area" });
    assert.equal(toggle.getAttribute("aria-pressed"), "false");

    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "coffee" } });

    await waitFor(
      () => {
        assert.ok(screen.getByText("New York Coffee House"));
        assert.ok(screen.getByText("Coffee Depot Knoxville"));
        assert.ok(screen.getByText("Coffee Depot NYC"));
      },
      { timeout: 3000 },
    );
    assert.equal(new URL(requestedUrls[0]).searchParams.get("viewbox"), null);
    assert.equal(new URL(requestedUrls[0]).searchParams.get("bounded"), null);

    // Enable the current map area filter: both geocoder and local features re-run.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute("aria-pressed"), "true");

    await waitFor(
      () => {
        assert.ok(screen.getByText("Knoxville Coffee Roasters"));
        assert.ok(screen.getByText("Coffee Depot Knoxville"));
        assert.equal(Boolean(screen.queryByText("Coffee Depot NYC")), false);
        assert.equal(Boolean(screen.queryByText("New York Coffee House")), false);
      },
      { timeout: 3000 },
    );
    const filteredUrl = new URL(requestedUrls[requestedUrls.length - 1]);
    assert.equal(filteredUrl.searchParams.get("viewbox"), "-84.5,35.8,-83.5,36.2");
    assert.equal(filteredUrl.searchParams.get("bounded"), "1");
  });

  it("shows an empty-in-area message when no places match inside the current map extent", async () => {
    setGeocodingFetch(() => Promise.resolve(Response.json([])));
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "tokyo" } });

    await waitFor(
      () => {
        assert.ok(screen.getByText("No places found in the current map area"));
      },
      { timeout: 3000 },
    );
  });

  it("warns inline when the active provider cannot apply the map-area filter and keeps local feature filtering", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      requestedUrls.push(String(input));
      return Promise.resolve(
        Response.json({
          status: "OK",
          results: [
            {
              formatted_address: "Global Google Match",
              geometry: { location: { lat: 40.71, lng: -74.01 } },
            },
          ],
        }),
      );
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "google",
          apiKeys: { google: "test-key" },
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
      layers: [
        geojsonLayer({
          id: "sites",
          name: "Sites",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                id: "in-area",
                properties: { name: "Depot Knoxville" },
                geometry: { type: "Point", coordinates: [-83.92, 35.96] },
              },
              {
                type: "Feature",
                id: "out-area",
                properties: { name: "Depot NYC" },
                geometry: { type: "Point", coordinates: [-74.01, 40.71] },
              },
            ],
          },
        }),
      ],
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    // No notice while filter is off.
    assert.equal(Boolean(screen.queryByRole("status")), false);

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    const notice = screen.getByRole("status");
    assert.match(notice.textContent ?? "", /Google does not support filtering by map area/);

    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "depot" } });

    await waitFor(
      () => {
        assert.ok(screen.getByText("Global Google Match"));
        assert.ok(screen.getByText("Depot Knoxville"));
        assert.equal(Boolean(screen.queryByText("Depot NYC")), false);
      },
      { timeout: 3000 },
    );
    assert.equal(new URL(requestedUrls[0]).searchParams.get("bounds"), null);
  });

  it("shows clear notices for antimeridian-crossing and unavailable map extents", () => {
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: [170, -20, 190, -10] },
    }));

    const engine = mockEngine([170, -20, 190, -10]);
    const view = render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    assert.match(screen.getByRole("status").textContent ?? "", /across the antimeridian/);

    engine.setBbox(undefined);
    act(() => {
      useAppStore.setState((state) => ({
        mapView: { ...state.mapView, bbox: undefined },
      }));
    });
    view.rerender(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));
    assert.match(
      screen.getByRole("status").textContent ?? "",
      /Current map area is unavailable for this view/,
    );
  });

  it("passes matching searchExtent on ArcGIS locator suggest and magicKey resolution", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/suggest")) {
        return Promise.resolve(
          Response.json({
            suggestions: [
              { text: "100 Main St, Knoxville", magicKey: "mk-42", isCollection: false },
            ],
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          spatialReference: { wkid: 4326 },
          candidates: [
            {
              address: "100 Main St, Knoxville",
              location: { x: -83.92, y: 35.96 },
              score: 100,
            },
          ],
        }),
      );
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "arcgis-locator",
          locatorId: "city",
          locators: [
            {
              id: "city",
              name: "City Locator",
              url: "https://gis.example.org/arcgis/rest/services/City/GeocodeServer",
              singleLineField: "SingleLine",
              suggest: true,
            },
          ],
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "100 Main" } });

    const option = await waitFor(() => screen.getByText("100 Main St, Knoxville"), {
      timeout: 3000,
    });
    fireEvent.mouseDown(option);

    await waitFor(() => assert.equal(requestedUrls.length, 2), { timeout: 3000 });
    const suggestUrl = new URL(requestedUrls[0]);
    const resolveUrl = new URL(requestedUrls[1]);
    assert.ok(suggestUrl.pathname.endsWith("/suggest"));
    assert.ok(resolveUrl.pathname.endsWith("/findAddressCandidates"));
    assert.equal(resolveUrl.searchParams.get("magicKey"), "mk-42");
    assert.equal(
      resolveUrl.searchParams.get("searchExtent"),
      suggestUrl.searchParams.get("searchExtent"),
    );
    assert.deepEqual(JSON.parse(suggestUrl.searchParams.get("searchExtent") ?? "{}"), {
      xmin: -84.5,
      ymin: 35.8,
      xmax: -83.5,
      ymax: 36.2,
      spatialReference: { wkid: 4326 },
    });
  });

  it("keeps StructuredLocatorSearchPopover open when toggling map-area filter and sends searchExtent", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      requestedUrls.push(String(input));
      return Promise.resolve(
        Response.json({
          spatialReference: { wkid: 4326 },
          candidates: [
            {
              address: "Parcel 42, Knoxville",
              location: { x: -83.92, y: 35.96 },
              score: 100,
            },
          ],
        }),
      );
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "arcgis-locator",
          locatorId: "parcels",
          locators: [
            {
              id: "parcels",
              name: "Parcels",
              url: "https://gis.example.org/arcgis/rest/services/Parcels/GeocodeServer",
              addressFields: ["Address", "City"],
            },
          ],
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Structured locator fields" }));
    assert.ok(screen.getByRole("dialog", { name: "Structured search (Parcels)" }));

    // Toggling the map-area filter below keeps the structured popover open.
    const mapAreaButton = screen.getByRole("button", { name: "Current map area" });
    fireEvent.mouseDown(mapAreaButton);
    fireEvent.click(mapAreaButton);
    assert.ok(screen.getByRole("dialog", { name: "Structured search (Parcels)" }));

    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "Parcel 42" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => assert.ok(screen.getByText("Parcel 42, Knoxville")), { timeout: 3000 });
    const url = new URL(requestedUrls[0]);
    assert.equal(url.searchParams.get("Address"), "Parcel 42");
    assert.deepEqual(JSON.parse(url.searchParams.get("searchExtent") ?? "{}"), {
      xmin: -84.5,
      ymin: 35.8,
      xmax: -83.5,
      ymax: 36.2,
      spatialReference: { wkid: 4326 },
    });
  });

  it("refreshes results on refocus after panning while closed, without popping open during the pan", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      const url = String(input);
      requestedUrls.push(url);
      const viewbox = new URL(url).searchParams.get("viewbox") ?? "";
      return Promise.resolve(
        Response.json(
          viewbox.startsWith("-122.5")
            ? [{ lat: "47.6", lon: "-122.33", display_name: "Seattle Cafe" }]
            : [{ lat: "35.96", lon: "-83.92", display_name: "Knoxville Cafe" }],
        ),
      );
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "cafe" } });

    await waitFor(() => assert.ok(screen.getByText("Knoxville Cafe")), { timeout: 3000 });
    assert.equal(requestedUrls.length, 1);

    // Blur to close the dropdown, then pan the map to Seattle.
    act(() => {
      input.blur();
    });
    fireEvent.blur(input, { relatedTarget: document.body });
    await waitFor(() => assert.equal(Boolean(screen.queryByText("Knoxville Cafe")), false), {
      timeout: 1000,
    });

    engine.setBbox(SEATTLE_BBOX);
    act(() => {
      useAppStore.setState((state) => ({
        mapView: { ...state.mapView, bbox: SEATTLE_BBOX },
      }));
    });

    // Wait briefly to confirm panning while closed does not fire a search or reopen.
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(requestedUrls.length, 1);
    assert.equal(Boolean(screen.queryByRole("listbox")), false);

    // Refocusing the input refreshes for the new map extent.
    fireEvent.focus(input);
    await waitFor(() => assert.ok(screen.getByText("Seattle Cafe")), { timeout: 3000 });
    assert.equal(requestedUrls.length, 2);
    assert.equal(new URL(requestedUrls[1]).searchParams.get("viewbox"), "-122.5,47.4,-122.1,47.8");
  });

  it("does not fall back to a stale stored bbox when the live engine reports no bbox", async () => {
    const requestedUrls: string[] = [];
    setGeocodingFetch((input) => {
      requestedUrls.push(String(input));
      return Promise.resolve(
        Response.json([{ lat: "40.71", lon: "-74.01", display_name: "Global Match" }]),
      );
    });

    // Store still carries a previous renderer's bbox, while the live engine
    // (for example Cesium) reports no 2D bbox.
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(undefined);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    assert.match(
      screen.getByRole("status").textContent ?? "",
      /Current map area is unavailable for this view/,
    );

    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: "coffee" } });

    await waitFor(() => assert.ok(screen.getByText("Global Match")), { timeout: 3000 });
    assert.equal(new URL(requestedUrls[0]).searchParams.get("viewbox"), null);
    assert.equal(new URL(requestedUrls[0]).searchParams.get("bounded"), null);
  });

  it("does not call readView on every keystroke render while the filter is enabled", () => {
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Current map area" }));
    engine.resetReadViewCalls();

    const input = screen.getByRole("combobox", { name: "Search places" });
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ab" } });
    fireEvent.change(input, { target: { value: "abc" } });

    assert.equal(engine.getReadViewCalls(), 0);
  });

  it("aborts in-flight requests and clears StructuredLocatorSearchPopover results when map-area scope toggles", async () => {
    let resolvePending: ((response: Response) => void) | null = null;
    let abortedCount = 0;
    setGeocodingFetch((_input, init) => {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1;
          reject(new DOMException("Aborted", "AbortError"));
        });
        resolvePending = resolve;
      });
    });

    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "arcgis-locator",
          locatorId: "parcels",
          locators: [
            {
              id: "parcels",
              name: "Parcels",
              url: "https://gis.example.org/arcgis/rest/services/Parcels/GeocodeServer",
              addressFields: ["Address", "City"],
            },
          ],
        },
      },
      mapView: { ...state.mapView, bbox: KNOXVILLE_BBOX },
    }));

    const engine = mockEngine(KNOXVILLE_BBOX);
    render(createElement(LayerPanelPlaceSearch, { mapControllerRef: engine.ref }));

    fireEvent.click(screen.getByRole("button", { name: "Structured locator fields" }));
    const addressInput = screen.getByLabelText("Address") as HTMLInputElement;
    fireEvent.change(addressInput, { target: { value: "Parcel 99" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => assert.equal(resolvePending !== null, true), { timeout: 1000 });

    // Toggling Current map area aborts the pending unfiltered request while keeping the typed value.
    const mapAreaButton = screen.getByRole("button", { name: "Current map area" });
    fireEvent.mouseDown(mapAreaButton);
    fireEvent.click(mapAreaButton);

    assert.equal(abortedCount, 1);
    assert.equal(addressInput.value, "Parcel 99");
    assert.equal(Boolean(screen.queryByText("Searching…")), false);

    // Now test clearing already-displayed results when toggling scope again.
    setGeocodingFetch(() =>
      Promise.resolve(
        Response.json({
          spatialReference: { wkid: 4326 },
          candidates: [
            {
              address: "Parcel 99, Knoxville",
              location: { x: -83.92, y: 35.96 },
              score: 100,
            },
          ],
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => assert.ok(screen.getByText("Parcel 99, Knoxville")), { timeout: 3000 });

    fireEvent.mouseDown(mapAreaButton);
    fireEvent.click(mapAreaButton);
    assert.equal(Boolean(screen.queryByText("Parcel 99, Knoxville")), false);
    assert.equal(addressInput.value, "Parcel 99");
  });
});

describe("LayerPanelPlaceSearch H3 cells", () => {
  afterEach(() => {
    setGeocodingFetch(null);
    setH3ModuleLoader(null);
  });

  function searchFor(text: string): string[] {
    const requested: string[] = [];
    setGeocodingFetch((input) => {
      requested.push(String(input));
      return Promise.resolve(
        Response.json([{ lat: "1", lon: "2", display_name: "Geocoder answer" }]),
      );
    });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: {
          ...state.preferences.geocoding,
          providerId: "nominatim",
          forwardEndpoint: FAST_ENDPOINT,
        },
      },
      layers: [],
    }));
    render(
      createElement(LayerPanelPlaceSearch, { mapControllerRef: mockEngine(KNOXVILLE_BBOX).ref }),
    );
    const input = screen.getByRole("combobox", { name: "Search places" });
    input.focus();
    fireEvent.change(input, { target: { value: text } });
    return requested;
  }

  it("offers the cell without asking the geocoder", async () => {
    const requested = searchFor("617700169958293503");
    await waitFor(() => assert.ok(screen.getByText(/8928308280fffff/)), { timeout: 3000 });
    assert.deepEqual(requested, []);
  });

  it("sends text that only has the shape of a cell to the geocoder", async () => {
    // A directed edge: the right length, but h3-js says it is no cell.
    const requested = searchFor("115283473fffffff");
    await waitFor(() => assert.ok(screen.getByText("Geocoder answer")), { timeout: 3000 });
    assert.equal(requested.length, 1);
  });

  it("falls through on h3-js load failure and retries after clear or edit", async () => {
    let attempts = 0;
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      setH3ModuleLoader(async () => {
        attempts += 1;
        if (attempts <= 2) throw new Error("chunk load failed");
        return import("h3-js");
      });

      const requested = searchFor("617700169958293503");
      await waitFor(() => assert.ok(screen.getByText("Geocoder answer")), { timeout: 3000 });
      assert.equal(attempts, 1);
      assert.equal(requested.length, 1);
      assert.equal(warnings.length, 1);

      // Editing resets the failed attempt so re-entering the cell retries h3-js.
      const input = screen.getByRole("combobox", { name: "Search places" });
      fireEvent.change(input, { target: { value: "61770016995829350" } });
      fireEvent.change(input, { target: { value: "617700169958293503" } });
      await waitFor(() => assert.equal(requested.length, 2), { timeout: 3000 });
      assert.equal(attempts, 2);
      assert.equal(warnings.length, 2);

      // Clearing also resets the failed attempt so the next lookup resolves locally.
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      input.focus();
      fireEvent.change(input, { target: { value: "617700169958293503" } });

      await waitFor(() => assert.ok(screen.getByText(/8928308280fffff/)), { timeout: 3000 });
      assert.equal(attempts, 3);
      assert.equal(requested.length, 2);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("keeps the dropdown closed when a slow h3-js load finishes after blur", async () => {
    let resolveLoad!: (mod: typeof import("h3-js")) => void;
    setH3ModuleLoader(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const requested = searchFor("617700169958293503");
    const input = screen.getByRole("combobox", { name: "Search places" });

    // Open the loading dropdown, then blur and wait for the 150ms blur close
    // timer to dismiss it before h3-js resolves.
    fireEvent.focus(input);
    await waitFor(() => assert.ok(screen.getByRole("listbox")), { timeout: 1000 });
    act(() => {
      input.blur();
    });
    fireEvent.blur(input, { relatedTarget: document.body });
    await waitFor(() => assert.equal(Boolean(screen.queryByRole("listbox")), false), {
      timeout: 1000,
    });

    const realH3 = await import("h3-js");
    await act(async () => {
      resolveLoad(realH3);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(Boolean(screen.queryByRole("listbox")), false);
    assert.deepEqual(requested, []);

    // Refocusing shows the resolved cell row immediately.
    input.focus();
    fireEvent.focus(input);
    await waitFor(() => assert.ok(screen.getByText(/8928308280fffff/)), { timeout: 3000 });
  });
});
