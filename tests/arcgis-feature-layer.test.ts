import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createEmptyProject,
  getHistoryCoalesceMs,
  parseProject,
  projectFromStore,
  redo,
  setHistoryCoalesceMs,
  undo,
  useAppStore,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Point } from "geojson";
import type { ArcGISEditInfo } from "../packages/plugins/src/plugins/arcgis-edits";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import {
  addArcGISLayer,
  keepArcGISLoad,
  setArcGISFetch,
  refreshArcGISFeatureLayer,
  reloadArcGISViewportLayer,
  restoreArcGISViewportLayers,
  saveArcGISLayerEdits,
} from "../packages/plugins/src/plugins/arcgis-layer";

// Minimal ArcGIS FeatureServer layer metadata (the `?f=json` response) with a
// geographic extent so the bounds resolve without Web Mercator reprojection,
// and a copyrightText so the attribution propagation can be asserted.
const LAYER_INFO = {
  name: "USA Major Cities",
  geometryType: "esriGeometryPoint",
  copyrightText: "© Example City Data",
  extent: {
    xmin: -160,
    ymin: 18,
    xmax: -154,
    ymax: 23,
    spatialReference: { wkid: 4326 },
  },
};

// The `/query?f=geojson` response — features carry the attributes that the label
// field picker (and attribute table) read once the layer is a GeoJSON layer.
const QUERY_GEOJSON = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [-157.8, 21.3] },
      properties: { NAME: "Honolulu", POPULATION: 350000 },
    },
  ],
};

// addArcGISLayer reads layer metadata via `response.json()` and query results via
// `response.text()` (it guards against HTML before parsing), so a mock response
// must answer both. `raw` overrides the text body (for the HTML-page case).
function jsonResponse(body: unknown, raw?: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => raw ?? JSON.stringify(body),
  } as Response;
}

/** Routes the two ArcGIS requests by URL: the query endpoint returns GeoJSON. */
function makeArcGISFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    return jsonResponse(url.includes("/query") ? QUERY_GEOJSON : LAYER_INFO);
  }) as typeof fetch;
}

const SERVICE_URL = "https://example.com/arcgis/rest/services/Cities/FeatureServer/0";

// The same layer, advertising offset paging and an ObjectID field, so a viewport
// query is one page of features followed by an empty one.
const VIEWPORT_LAYER_INFO = {
  ...LAYER_INFO,
  objectIdField: "OBJECTID",
  advancedQueryCapabilities: { supportsPagination: true, supportsOrderBy: true },
};

function viewportFeature(objectId: number) {
  return {
    type: "Feature",
    id: objectId,
    geometry: { type: "Point", coordinates: [-157.8, 21.3] },
    properties: { OBJECTID: objectId, NAME: `City ${objectId}` },
  };
}

/**
 * A fake interactive map whose bounds the test can move, recording the
 * listeners the viewport loader attaches and detaches.
 */
function fakeViewportMap(initial: [number, number, number, number]) {
  let [west, south, east, north] = initial;
  const listeners = new Map<string, () => void>();
  const offCalls: Array<[string, () => void]> = [];
  const map = {
    getBounds: () => ({
      getWest: () => west,
      getSouth: () => south,
      getEast: () => east,
      getNorth: () => north,
    }),
    // Zoomed in far enough that viewport queries load full-resolution GeoJSON.
    getZoom: () => 14,
    isMoving: () => false,
    on: (event: string, listener: () => void) => listeners.set(event, listener),
    off: (event: string, listener: () => void) => {
      offCalls.push([event, listener]);
      listeners.delete(event);
    },
  };
  return {
    listeners,
    map,
    offCalls,
    setBounds: (next: [number, number, number, number]) => {
      [west, south, east, north] = next;
    },
  };
}

/** Let the loader's queued fetches and store writes settle. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface FakeArcGISServiceOptions {
  /** The per-query ceiling the service actually enforces. */
  maxRecordCount: number;
  /**
   * Drop `maxRecordCount` from the layer metadata while still enforcing it.
   * Real services do this, and it is what lets the caller's page size exceed
   * the cap the service will honor.
   */
  hideMaxRecordCount?: boolean;
  /**
   * Refuse `returnCountOnly`, as a service with statistics disabled does. The
   * walk then has no total to measure its result against.
   */
  hideCount?: boolean;
  /** Whether `resultOffset` is actually honored (false replays page one). */
  honorsOffset?: boolean;
  /** Whether the layer advertises `advancedQueryCapabilities.supportsPagination`. */
  supportsPagination?: boolean;
  /** Feature count the service holds. */
  total: number;
}

/**
 * A fake ArcGIS FeatureServer layer that behaves like a real one: it caps each
 * page at `maxRecordCount`, flags `exceededTransferLimit`, and answers
 * `returnCountOnly`/`returnIdsOnly`. Records what was asked of it so a test can
 * assert on the request pattern, not just the assembled result.
 */
function fakeArcGISService(config: FakeArcGISServiceOptions) {
  const { total, maxRecordCount } = config;
  const honorsOffset = config.honorsOffset !== false;
  const supportsPagination = config.supportsPagination !== false;
  const objectIds = Array.from({ length: total }, (_, index) => index + 1);
  const queries: string[] = [];
  const pageSizes: number[] = [];
  const objectIdRanges: Array<[number, number]> = [];

  const feature = (objectId: number) => ({
    type: "Feature" as const,
    id: objectId,
    geometry: { type: "Point" as const, coordinates: [-157.8, 21.3] },
    properties: { OBJECTID: objectId, NAME: `City ${objectId}` },
  });

  const layerInfo = {
    ...LAYER_INFO,
    maxRecordCount: config.hideMaxRecordCount ? undefined : maxRecordCount,
    objectIdField: "OBJECTID",
    advancedQueryCapabilities: { supportsPagination, supportsOrderBy: true },
  };

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (!url.pathname.endsWith("/query")) return jsonResponse(layerInfo);

    const params = url.searchParams;
    if (params.get("returnCountOnly") === "true") {
      return config.hideCount ? jsonResponse({}) : jsonResponse({ count: total });
    }
    if (params.get("returnIdsOnly") === "true") {
      return jsonResponse({ objectIdFieldName: "OBJECTID", objectIds });
    }

    queries.push(url.toString());

    // ObjectID-range paging: `OBJECTID >= a AND OBJECTID <= b`.
    const range = /OBJECTID >= (\d+) AND OBJECTID <= (\d+)/.exec(params.get("where") ?? "");
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      objectIdRanges.push([from, to]);
      const selected = objectIds.filter((id) => id >= from && id <= to).slice(0, maxRecordCount);
      return jsonResponse({
        type: "FeatureCollection",
        features: selected.map(feature),
        exceededTransferLimit: selected.length < to - from + 1,
      });
    }

    // resultOffset/resultRecordCount paging.
    const requested = Number(params.get("resultRecordCount") ?? total);
    pageSizes.push(requested);
    const offset = honorsOffset ? Number(params.get("resultOffset") ?? 0) : 0;
    const size = Math.min(requested, maxRecordCount);
    const selected = objectIds.slice(offset, offset + size);
    return jsonResponse({
      type: "FeatureCollection",
      features: selected.map(feature),
      // Real services report the cap in the GeoJSON `properties` bag.
      properties: { exceededTransferLimit: offset + selected.length < total },
    });
  }) as typeof fetch;

  return { fetch: fetchImpl, objectIds, objectIdRanges, pageSizes, queries };
}

/** Collect `console.warn` output for the duration of a test. */
function captureWarnings() {
  const messages: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  };
  return {
    messages,
    restore: () => {
      console.warn = originalWarn;
    },
  };
}

describe("addArcGISLayer (feature layer)", () => {
  let fitBoundsCalls: Array<[number, number, number, number]>;
  let app: GeoLibreAppAPI;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    useAppStore.getState().newProject({ name: "ArcGIS" });
    useAppStore.temporal.getState().clear();
    fitBoundsCalls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = makeArcGISFetch();
    app = {
      // The feature path never touches the map; only fitBounds is exercised.
      getMap: () => null,
      fitBounds: (bounds: [number, number, number, number]) => {
        fitBoundsCalls.push(bounds);
      },
    } as unknown as GeoLibreAppAPI;
  });

  afterEach(() => {
    setArcGISFetch(null);
    globalThis.fetch = originalFetch;
  });

  for (const supportsPagination of [true, false]) {
    it(`uses the installed transport for metadata, counts, paging, and refresh (pagination=${supportsPagination})`, async () => {
      const service = fakeArcGISService({ total: 5, maxRecordCount: 2, supportsPagination });
      const urls: string[] = [];
      globalThis.fetch = async () => {
        throw new TypeError("Browser fetch blocked by CORS");
      };
      setArcGISFetch(async (input, init) => {
        urls.push(String(input));
        return service.fetch(input, init);
      });
      const id = await addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: SERVICE_URL,
        name: "Native cities",
      });
      const layer = useAppStore.getState().layers.find((entry) => entry.id === id)!;
      assert.equal(layer.geojson?.features.length, 5);
      assert.ok(urls.some((url) => url.includes("returnCountOnly=true")));
      if (!supportsPagination) assert.ok(urls.some((url) => url.includes("returnIdsOnly=true")));
      const refreshed = await refreshArcGISFeatureLayer({
        queryUrl: String(layer.source.arcgisQueryUrl),
      });
      assert.equal(refreshed.features.length, 5);
      setArcGISFetch(null);
      await assert.rejects(
        refreshArcGISFeatureLayer({ queryUrl: String(layer.source.arcgisQueryUrl) }),
        /Browser fetch blocked/,
      );
    });
  }

  it("loads a feature layer as a GeoJSON layer with its attributes intact", async () => {
    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      name: "Cities",
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.ok(layer, "expected the feature layer to be added to the store");
    // A plain GeoJSON layer (not an opaque external-native "arcgis" layer) is
    // what unlocks labels, the attribute table, identify, and symbology.
    assert.equal(layer.type, "geojson");
    assert.notEqual(layer.metadata.externalNativeLayer, true);
    assert.equal(layer.geojson?.features.length, 1);
    // The attributes the label field picker reads must survive the round trip.
    assert.deepEqual(Object.keys(layer.geojson?.features[0]?.properties ?? {}), [
      "NAME",
      "POPULATION",
    ]);
    // The persisted source path is the GeoJSON query endpoint (so a refresh
    // re-fetches features), not the service-description base URL.
    assert.match(layer.sourcePath ?? "", /\/FeatureServer\/0\/query\?/);
    // The service copyright is carried into MapLibre's attribution control.
    assert.equal(layer.source.attribution, "© Example City Data");
    // The geographic extent is fitted directly (no Web Mercator conversion).
    assert.deepEqual(fitBoundsCalls, [[-160, 18, -154, 23]]);
  });

  it("reassembles nested rings exported as separate ArcGIS polygons", async () => {
    const malformedMask = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { NAME: "Mask" },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [0, 0],
                  [0, 10],
                  [10, 10],
                  [10, 0],
                  [0, 0],
                ],
              ],
              [
                [
                  [2, 2],
                  [8, 2],
                  [8, 8],
                  [2, 8],
                  [2, 2],
                ],
              ],
              [
                [
                  [4, 4],
                  [4, 6],
                  [6, 6],
                  [6, 4],
                  [4, 4],
                ],
              ],
              [
                [
                  [9, 1],
                  [12, 1],
                  [12, 4],
                  [9, 4],
                  [9, 1],
                ],
              ],
            ],
          },
        },
      ],
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      return jsonResponse(url.includes("/query") ? malformedMask : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    const geometry = useAppStore.getState().layers.find((layer) => layer.id === id)?.geojson
      ?.features[0].geometry;

    assert.equal(geometry?.type, "MultiPolygon");
    if (geometry?.type !== "MultiPolygon") return;
    assert.equal(
      geometry.coordinates.length,
      3,
      "the nested island and overlapping polygon remain separate polygons",
    );
    assert.equal(geometry.coordinates[0].length, 2, "the contained ring becomes a hole");
    assert.deepEqual(geometry.coordinates[1][0][0], [4, 4]);
  });

  it("leaves disjoint one-ring ArcGIS polygons unchanged", async () => {
    const disjointGeometry = {
      type: "MultiPolygon" as const,
      coordinates: [
        [
          [
            [0, 0],
            [0, 2],
            [2, 2],
            [2, 0],
            [0, 0],
          ],
        ],
        [
          [
            [10, 10],
            [10, 12],
            [12, 12],
            [12, 10],
            [10, 10],
          ],
        ],
      ],
    };
    const response = {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: disjointGeometry }],
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      return jsonResponse(url.includes("/query") ? response : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });

    assert.deepEqual(
      useAppStore.getState().layers.find((layer) => layer.id === id)?.geojson?.features[0].geometry,
      disjointGeometry,
    );
  });

  it("adds an interactive layer immediately and queries the current viewport", async () => {
    const requests: URL[] = [];
    // Only the first page of each viewport query is deferred, so the test can
    // settle them out of order; the follow-up page is empty and ends the walk.
    const pages: Array<(response: Response) => void> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      if (Number(url.searchParams.get("resultOffset") ?? "0") > 0) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      requests.push(url);
      return new Promise<Response>((resolve) => pages.push(resolve));
    }) as typeof fetch;

    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    const initial = useAppStore.getState().layers.find((layer) => layer.id === id);
    assert.equal(initial?.geojson?.features.length, 0);
    assert.equal(initial?.metadata.viewportLoading, true);
    // Zoom to layer frames the service extent, not the (empty) view.
    assert.deepEqual(initial?.metadata.bounds, [-160, 18, -154, 23]);
    const move = view.listeners.get("moveend");
    assert.ok(move, "expected a moveend listener");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].searchParams.get("geometry"), "144,-39,146,-37");
    assert.equal(requests[0].searchParams.get("geometryType"), "esriGeometryEnvelope");
    assert.equal(requests[0].searchParams.get("spatialRel"), "esriSpatialRelIntersects");

    // Pan before the first query lands: the replacement must query the new
    // extent, and the superseded response must not overwrite it.
    view.setBounds([150, -35, 152, -33]);
    move();
    await settle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].searchParams.get("geometry"), "150,-35,152,-33");

    pages[0](jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] }));
    await settle();
    assert.equal(
      useAppStore.getState().layers.find((layer) => layer.id === id)?.geojson?.features.length,
      0,
      "the superseded viewport response must be discarded",
    );

    pages[1](jsonResponse({ type: "FeatureCollection", features: [viewportFeature(2)] }));
    await settle();
    const loaded = useAppStore.getState().layers.find((layer) => layer.id === id);
    assert.deepEqual(
      loaded?.geojson?.features.map((feature) => feature.properties?.OBJECTID),
      [2],
    );

    // Removing the layer detaches the listener it registered.
    useAppStore.getState().removeLayer(id);
    assert.deepEqual(view.offCalls, [["moveend", move]]);
  });

  it("asks the server to project a projected-CRS extent without waiting on it", async () => {
    const extentRequests: URL[] = [];
    const extentResponses: Array<(response: Response) => void> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) {
        return jsonResponse({
          ...VIEWPORT_LAYER_INFO,
          // Projected (Nevada State Plane East), but small enough to pass for
          // degrees: only the WKID says it is not longitude and latitude.
          extent: {
            xmin: 10,
            ymin: 20,
            xmax: 30,
            ymax: 40,
            spatialReference: { wkid: 102707 },
          },
        });
      }
      if (url.searchParams.get("returnExtentOnly") === "true") {
        extentRequests.push(url);
        return new Promise<Response>((resolve) => extentResponses.push(resolve));
      }
      return jsonResponse({ type: "FeatureCollection", features: [] });
    }) as typeof fetch;
    const projectedExtent = () =>
      jsonResponse({
        extent: {
          xmin: -115.4,
          ymin: 36.0,
          xmax: -115.0,
          ymax: 36.3,
          spatialReference: { wkid: 4326 },
        },
      });

    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;
    const add = () =>
      addArcGISLayer(app, { layerType: "feature", sourceType: "url", url: SERVICE_URL });
    const layerById = (id: string) => useAppStore.getState().layers.find((item) => item.id === id);

    // The add resolves, fully set up, while the extent request is still out.
    const id = await add();
    await settle();
    assert.equal(extentRequests.length, 1);
    assert.equal(extentRequests[0].searchParams.get("outSR"), "4326");
    assert.equal(layerById(id)?.metadata.viewportLoading, true);
    assert.equal(layerById(id)?.metadata.bounds, undefined);
    assert.deepEqual(fitBoundsCalls, []);

    extentResponses[0](projectedExtent());
    await settle();
    assert.deepEqual(layerById(id)?.metadata.bounds, [-115.4, 36.0, -115.0, 36.3]);
    assert.deepEqual(fitBoundsCalls, [[-115.4, 36.0, -115.0, 36.3]]);
    useAppStore.getState().removeLayer(id);

    // A layer removed before its extent lands is left alone.
    const removed = await add();
    await settle();
    useAppStore.getState().removeLayer(removed);
    extentResponses[1](projectedExtent());
    await settle();
    assert.equal(layerById(removed), undefined);
    assert.equal(fitBoundsCalls.length, 1);

    // The user moved the view while the extent was out: store it, but do not
    // pull the camera back.
    const panned = await add();
    await settle();
    view.setBounds([150, -35, 152, -33]);
    extentResponses[2](projectedExtent());
    await settle();
    assert.deepEqual(layerById(panned)?.metadata.bounds, [-115.4, 36.0, -115.0, 36.3]);
    assert.equal(fitBoundsCalls.length, 1);
    useAppStore.getState().removeLayer(panned);
  });

  it("reads any geographic WKID's extent as degrees, without asking the server", async () => {
    let extentRequests = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) {
        return jsonResponse({
          ...VIEWPORT_LAYER_INFO,
          // GRS 1980 geographic: not WGS84, but degrees all the same.
          extent: { xmin: 10, ymin: 20, xmax: 30, ymax: 40, spatialReference: { wkid: 4019 } },
        });
      }
      if (url.searchParams.get("returnExtentOnly") === "true") extentRequests += 1;
      return jsonResponse({ type: "FeatureCollection", features: [] });
    }) as typeof fetch;
    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.deepEqual(layer?.metadata.bounds, [10, 20, 30, 40]);
    assert.equal(extentRequests, 0);
    useAppStore.getState().removeLayer(id);
  });

  it("ignores a superseded viewport query that fails for its own reasons", async () => {
    const rejections: Array<(error: Error) => void> = [];
    let pan = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      if (offset > 0) return jsonResponse({ type: "FeatureCollection", features: [] });
      // The first query never resolves until the test rejects it by hand; the
      // replacement answers normally.
      if (pan) return jsonResponse({ type: "FeatureCollection", features: [viewportFeature(7)] });
      return new Promise<Response>((_resolve, reject) => rejections.push(reject));
    }) as typeof fetch;

    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    pan = true;
    view.setBounds([150, -35, 152, -33]);
    view.listeners.get("moveend")?.();
    await settle();

    // A plain network failure, not an AbortError, landing after the pan.
    rejections[0](new Error("Connection reset"));
    await settle();

    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(
      layer?.connection?.lastError ?? null,
      null,
      "a stale failure must not be reported",
    );
    assert.equal(layer?.geojson?.features.length, 1);
  });

  it("records a failed viewport query on the layer connection and clears it", async () => {
    let fail = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      if (fail) throw new Error("Network unreachable");
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      return jsonResponse({
        type: "FeatureCollection",
        features: offset > 0 ? [] : [viewportFeature(1)],
      });
    }) as typeof fetch;

    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    // The Layers panel renders this as its sync-error status line.
    assert.match(
      useAppStore.getState().layers.find((layer) => layer.id === id)?.connection?.lastError ?? "",
      /Network unreachable/,
    );

    fail = false;
    view.listeners.get("moveend")?.();
    await settle();
    const recovered = useAppStore.getState().layers.find((layer) => layer.id === id);
    assert.equal(recovered?.connection?.lastError, null);
    assert.equal(recovered?.geojson?.features.length, 1);
  });

  it("splits an antimeridian-crossing viewport into two envelopes", async () => {
    const geometries: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      if (offset > 0) return jsonResponse({ type: "FeatureCollection", features: [] });
      geometries.push(url.searchParams.get("geometry") ?? "");
      // Both halves return the feature straddling the dateline.
      return jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }) as typeof fetch;

    const view = fakeViewportMap([170, -20, -170, 20]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    // Clamping each edge on its own would have inverted this envelope into
    // `170,-20,-170,20`, which ArcGIS answers with nothing.
    assert.deepEqual([...geometries].sort(), ["-180,-20,-170,20", "170,-20,180,20"]);
    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(layer?.geojson?.features.length, 1, "the shared feature is published once");
  });

  it("treats an envelope that matches nothing as empty, not as a failed query", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      if (Number(url.searchParams.get("resultOffset") ?? "0") > 0) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      // What a hosted service answers a quantized query over an empty envelope
      // with: plain Esri JSON with no `transform`, so not a quantized set either.
      if (url.searchParams.get("geometry")?.startsWith("170,")) {
        return jsonResponse({
          objectIdFieldName: "OBJECTID",
          uniqueIdField: { name: "OBJECTID", isSystemMaintained: true },
          globalIdFieldName: "",
          geometryProperties: { shapeAreaFieldName: "Shape__Area" },
          features: [],
        });
      }
      return jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }) as typeof fetch;

    const view = fakeViewportMap([170, -20, -170, 20]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();

    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(layer?.connection?.lastError ?? null, null);
    assert.equal(layer?.geojson?.features.length, 1);
    assert.equal((await reloadArcGISViewportLayer(id))?.features.length, 1);
  });

  // The exact body Vicmap_Parcel returns (with HTTP 200) when it exceeds its
  // own query timeout on a wide extent — it blames the parameters, which are
  // correct: the identical request succeeds on a retry (GeoLibre#1756).
  const TIMEOUT_ENVELOPE = {
    error: {
      code: 400,
      message: "",
      details: ["Unable to perform query. Please check your parameters."],
    },
  };

  /** Answers the first `failures` viewport queries with a service timeout. */
  function timingOutService(failures: number) {
    const state = { attempts: 0 };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      if (Number(url.searchParams.get("resultOffset") ?? "0") > 0) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      state.attempts += 1;
      return state.attempts <= failures
        ? jsonResponse(TIMEOUT_ENVELOPE)
        : jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }) as typeof fetch;
    return state;
  }

  async function addViewportLayer(): Promise<string> {
    const view = fakeViewportMap([144, -39, 146, -37]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;
    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });
    await settle();
    return id;
  }

  it("retries a viewport query the service timed out on", async () => {
    const state = timingOutService(1);
    const id = await addViewportLayer();

    assert.equal(state.attempts, 2, "the timed-out query is retried once");
    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(layer?.geojson?.features.length, 1, "the retry's features are published");
    assert.equal(layer?.connection?.lastError ?? null, null, "a recovered query reports no error");
  });

  it("reports actionable guidance when the retry times out too", async () => {
    const state = timingOutService(Number.POSITIVE_INFINITY);
    const id = await addViewportLayer();

    assert.equal(state.attempts, 2, "retried once, not indefinitely");
    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    // Not ArcGIS's own "check your parameters", which sends the user nowhere.
    assert.match(
      layer?.connection?.lastError ?? "",
      /did not return features for this extent in time/,
    );
  });

  it("re-binds a reopened project's layer to the viewport", async () => {
    const geometries: string[] = [];
    let metadataFailures = 1;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) {
        // The first metadata read fails, as a flaky reopen would.
        if (metadataFailures > 0) {
          metadataFailures -= 1;
          throw new Error("Service unavailable");
        }
        return jsonResponse(VIEWPORT_LAYER_INFO);
      }
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      if (offset > 0) return jsonResponse({ type: "FeatureCollection", features: [] });
      geometries.push(url.searchParams.get("geometry") ?? "");
      return jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }) as typeof fetch;

    // A layer as a saved project restores it: viewport metadata and the stored
    // query URL, but no live loader.
    const id = useAppStore
      .getState()
      .addGeoJsonLayer("Restored", { type: "FeatureCollection", features: [] }, undefined, null);
    useAppStore.getState().updateLayer(id, {
      source: { type: "geojson", arcgisQueryUrl: `${SERVICE_URL}/query` },
      metadata: { sourceKind: "arcgis-feature-query", viewportLoading: true },
    });
    assert.equal(reloadArcGISViewportLayer(id), null, "no loader before the project is restored");

    const view = fakeViewportMap([144, -39, 146, -37]);
    restoreArcGISViewportLayers({ getMap: () => view.map } as unknown as GeoLibreAppAPI);
    // Registered before the metadata fetch is even started, so a refresh in
    // this window never finds the layer unbound.
    assert.ok(view.listeners.has("moveend"), "the loader binds synchronously");
    await settle();

    // The first query failed on metadata, which is reported, not swallowed.
    assert.match(
      useAppStore.getState().layers.find((layer) => layer.id === id)?.connection?.lastError ?? "",
      /Service unavailable/,
    );

    // The next pan retries the metadata rather than staying stuck.
    view.setBounds([150, -35, 152, -33]);
    view.listeners.get("moveend")?.();
    await settle();
    assert.deepEqual(geometries, ["150,-35,152,-33"]);
    const restored = useAppStore.getState().layers.find((layer) => layer.id === id);
    assert.equal(restored?.connection?.lastError, null);
    assert.equal(restored?.geojson?.features.length, 1);

    // Re-running the restore against a new map rebinds rather than skipping.
    const remounted = fakeViewportMap([10, 10, 12, 12]);
    restoreArcGISViewportLayers({ getMap: () => remounted.map } as unknown as GeoLibreAppAPI);
    await settle();
    assert.deepEqual(
      view.offCalls.map(([event]) => event),
      ["moveend"],
      "the loader detaches from the old map",
    );
    assert.ok(remounted.listeners.has("moveend"));
    assert.deepEqual(geometries, ["150,-35,152,-33", "10,10,12,12"]);

    // A refresh takes this same bounded path rather than the unbounded replay.
    const reloaded = await reloadArcGISViewportLayer(id);
    assert.equal(reloaded?.features.length, 1);
    assert.deepEqual(geometries, ["150,-35,152,-33", "10,10,12,12", "10,10,12,12"]);
  });

  it("unbinds a loader when another project with the same layer id opens", async () => {
    const geometries: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      if (offset > 0) return jsonResponse({ type: "FeatureCollection", features: [] });
      geometries.push(`${url.origin}${url.pathname} ${url.searchParams.get("geometry")}`);
      return jsonResponse({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }) as typeof fetch;

    const restoredLayer = (queryUrl: string) => {
      const id = useAppStore
        .getState()
        .addGeoJsonLayer("Restored", { type: "FeatureCollection", features: [] }, undefined, null);
      useAppStore.getState().updateLayer(id, {
        source: { type: "geojson", arcgisQueryUrl: queryUrl },
        metadata: { sourceKind: "arcgis-feature-query", viewportLoading: true },
      });
      return useAppStore.getState().layers.find((layer) => layer.id === id)!;
    };
    const first = restoredLayer(`${SERVICE_URL}/query`);
    const view = fakeViewportMap([144, -39, 146, -37]);
    restoreArcGISViewportLayers({ getMap: () => view.map } as unknown as GeoLibreAppAPI);
    assert.ok(view.listeners.has("moveend"));

    // The next project holds a layer with the same id but another service.
    const otherUrl = "https://other.example.com/arcgis/rest/services/B/FeatureServer/0/query";
    const project = createEmptyProject("Other");
    project.layers = [{ ...first, source: { type: "geojson", arcgisQueryUrl: otherUrl } }];
    await settle();
    const beforeSwitch = geometries.length;
    useAppStore.getState().loadProject(project, null);
    assert.deepEqual(
      view.offCalls.map(([event]) => event),
      ["moveend"],
      "the old project's loader detaches",
    );
    assert.equal(reloadArcGISViewportLayer(first.id), null, "no loader until the restore runs");

    // The replacement's restore binds a loader to its own service.
    restoreArcGISViewportLayers({ getMap: () => view.map } as unknown as GeoLibreAppAPI);
    await reloadArcGISViewportLayer(first.id);
    // A pan reaches only the new loader.
    view.listeners.get("moveend")?.();
    await settle();
    const afterSwitch = geometries.slice(beforeSwitch);
    assert.ok(afterSwitch.length > 0);
    assert.ok(
      afterSwitch.every((query) => query.startsWith(otherUrl)),
      afterSwitch.join("\n"),
    );
  });

  it("holds a split viewport to maxFeatures across both envelopes", async () => {
    // Each half answers with the cap's worth of distinct features, so an
    // uncoordinated limit would leave the layer holding twice the maximum.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (!url.pathname.endsWith("/query")) return jsonResponse(VIEWPORT_LAYER_INFO);
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      if (offset > 0) return jsonResponse({ type: "FeatureCollection", features: [] });
      const west = url.searchParams.get("geometry")?.startsWith("170") === true;
      return jsonResponse({
        type: "FeatureCollection",
        features: west
          ? [viewportFeature(1), viewportFeature(2)]
          : [viewportFeature(3), viewportFeature(4)],
      });
    }) as typeof fetch;

    const view = fakeViewportMap([170, -20, -170, 20]);
    app = {
      getMap: () => view.map,
      fitBounds: (bounds: [number, number, number, number]) => fitBoundsCalls.push(bounds),
    } as unknown as GeoLibreAppAPI;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
      maxFeatures: 2,
    });
    await settle();

    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(layer?.geojson?.features.length, 2);
  });

  it("never persists the access token in the refresh URL", async () => {
    const fetchUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchUrls.push(url);
      return jsonResponse(url.includes("/query") ? QUERY_GEOJSON : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      token: "secret-token-123",
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    // The token reaches the live request but must not be saved to the project.
    assert.ok(
      fetchUrls.some((url) => url.includes("token=secret-token-123")),
      "expected the query request to carry the token",
    );
    assert.doesNotMatch(layer?.sourcePath ?? "", /token=/);
  });

  it("rejects a non-GeoJSON query response instead of adding an empty layer", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      return url.includes("/query")
        ? jsonResponse({ error: { message: "Token Required" } })
        : jsonResponse(LAYER_INFO);
    }) as typeof fetch;

    await assert.rejects(
      addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      }),
      /Token Required/,
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  // ArcGIS routinely leaves `message` empty and puts the only useful text in
  // `details` — asking a hosted FeatureServer for a layer id it does not have
  // answers `{"code":400,"message":"","details":["The requested layer (layerId:
  // 0) was not found."]}`. Reporting the generic fallback instead hides the one
  // thing the user needs to correct.
  it("surfaces error `details` when the service leaves `message` empty", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        error: {
          code: 400,
          message: "",
          details: ["The requested layer (layerId: 0) was not found."],
        },
      })) as typeof fetch;

    await assert.rejects(
      addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      }),
      /The requested layer \(layerId: 0\) was not found\./,
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("rejects an HTML login page returned with a 200 status", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      return url.includes("/query")
        ? jsonResponse(null, "<!DOCTYPE html><html><body>Sign in</body></html>")
        : jsonResponse(LAYER_INFO);
    }) as typeof fetch;

    await assert.rejects(
      addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      }),
      /HTML instead of GeoJSON/,
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("warns but still loads when the query exceeds the service record limit", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      return url.includes("/query")
        ? jsonResponse({ ...QUERY_GEOJSON, exceededTransferLimit: true })
        : jsonResponse(LAYER_INFO);
    }) as typeof fetch;

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const id = await addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: "https://example.com/arcgis/rest/services/Cities/FeatureServer/0",
      });
      // The partial dataset still loads — truncation must not block the layer.
      const layer = useAppStore.getState().layers.find((l) => l.id === id);
      assert.equal(layer?.geojson?.features.length, 1);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /truncated/i);
  });

  it("pages a large layer into many requests instead of one unbounded query", async () => {
    // The shape of GeoLibre#1745: a service that answers the unbounded
    // `where=1=1` query with a 500 but pages the same data back fine.
    const service = fakeArcGISService({ total: 2500, maxRecordCount: 50_000 });
    globalThis.fetch = service.fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.equal(layer?.geojson?.features.length, 2500);
    // Every ObjectID exactly once — no page overlapped or was skipped.
    const ids = layer?.geojson?.features.map((feature) => feature.id) ?? [];
    assert.deepEqual(ids, service.objectIds);
    // The default page size is used rather than the service's 50000 ceiling,
    // which is the ceiling that makes these services fall over. The third
    // request asks for a full page too and simply gets a short one back, which
    // is how the walk learns it has reached the end.
    assert.deepEqual(service.pageSizes, [1000, 1000, 1000]);
    // Paging is ordered by the ObjectID field so pages cannot drift.
    assert.ok(service.queries.every((url) => url.includes("orderByFields=OBJECTID")));
    // The unbounded single-shot query is never sent.
    assert.ok(service.queries.every((url) => url.includes("resultRecordCount=")));
  });

  it("holds the page size under the service's maxRecordCount", async () => {
    const service = fakeArcGISService({ total: 300, maxRecordCount: 100 });
    globalThis.fetch = service.fetch;

    await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
      // Asking for more than the service will return would make a capped page
      // look like the last one and silently drop the rest of the layer.
      pageSize: 5000,
    });

    assert.deepEqual(service.pageSizes, [100, 100, 100]);
    assert.equal(
      useAppStore.getState().layers[0]?.geojson?.features.length,
      300,
      "expected the whole layer despite the oversized page request",
    );
  });

  it("uses a caller-supplied page size and reports progress per page", async () => {
    const service = fakeArcGISService({ total: 250, maxRecordCount: 2000 });
    globalThis.fetch = service.fetch;
    const progress: Array<[number, number | null]> = [];

    await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
      pageSize: 100,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    assert.deepEqual(service.pageSizes, [100, 100, 100]);
    // The running count carries the service's own total, so the Add Data dialog
    // can show "Loaded 200 of 250" rather than an inert spinner.
    assert.deepEqual(progress, [
      [100, 250],
      [200, 250],
      [250, 250],
    ]);
  });

  it("stops at maxFeatures and warns that the layer is partial", async () => {
    const service = fakeArcGISService({ total: 5000, maxRecordCount: 2000 });
    globalThis.fetch = service.fetch;

    const warnings = captureWarnings();
    let id: string;
    try {
      id = await addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: SERVICE_URL,
        pageSize: 400,
        maxFeatures: 900,
      });
    } finally {
      warnings.restore();
    }

    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === id)?.geojson?.features.length,
      900,
    );
    // The final page is trimmed to the cap rather than overshooting it.
    assert.deepEqual(service.pageSizes, [400, 400, 100]);
    assert.match(warnings.messages.join("\n"), /maximum of 900 features/);
  });

  it("walks ObjectIDs when the service does not support resultOffset paging", async () => {
    const service = fakeArcGISService({
      total: 250,
      maxRecordCount: 100,
      supportsPagination: false,
    });
    globalThis.fetch = service.fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });

    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === id)?.geojson?.features.length,
      250,
    );
    // ObjectID ranges, not resultOffset — this is the path older ArcGIS Server
    // deployments need.
    assert.ok(service.queries.every((url) => !url.includes("resultOffset=")));
    assert.deepEqual(service.objectIdRanges, [
      [1, 100],
      [101, 200],
      [201, 250],
    ]);
  });

  // The ObjectID walk consumes ids by advancing past the requested range, so a
  // page the service caps below that range would drop the ids it did not
  // return. Reachable whenever the page size exceeds the service's real cap,
  // which is what happens when the metadata omits `maxRecordCount`.
  it("re-requests a smaller ObjectID range when the service caps the page", async () => {
    const service = fakeArcGISService({
      total: 700,
      maxRecordCount: 250,
      hideMaxRecordCount: true,
      supportsPagination: false,
    });
    globalThis.fetch = service.fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });

    const features =
      useAppStore.getState().layers.find((l) => l.id === id)?.geojson?.features ?? [];
    assert.equal(features.length, 700, "expected no ObjectID to be skipped");
    assert.deepEqual(
      features.map((feature) => feature.id),
      service.objectIds,
    );
    // The oversized first range is retried at the cap the service revealed,
    // then the walk proceeds in 250-id steps.
    assert.deepEqual(service.objectIdRanges, [
      [1, 700],
      [1, 250],
      [251, 500],
      [501, 700],
    ]);
  });

  // The page guard stops the ObjectID walk with ids still unread. A service
  // that will not answer `returnCountOnly` leaves no total to compare against,
  // so without the guard reporting truncation the short layer looks complete.
  it("reports truncation when the page guard stops the ObjectID walk", async () => {
    // MAX_ARCGIS_PAGES (5000) pages of one id each, against 5001 ids.
    const service = fakeArcGISService({
      total: 5001,
      maxRecordCount: 1,
      supportsPagination: false,
      hideCount: true,
    });
    globalThis.fetch = service.fetch;

    const warnings = captureWarnings();
    let id: string;
    try {
      id = await addArcGISLayer(app, {
        layerType: "feature",
        sourceType: "url",
        url: SERVICE_URL,
      });
    } finally {
      warnings.restore();
    }

    const features =
      useAppStore.getState().layers.find((l) => l.id === id)?.geojson?.features ?? [];
    assert.equal(features.length, 5000, "expected the walk to stop at the page guard");
    assert.match(warnings.messages.join("\n"), /truncated: loaded 5000 features/);
  });

  it("falls back to ObjectIDs when a service advertises paging it ignores", async () => {
    // Advertises supportsPagination but replays page one for every offset —
    // without detection that loops forever over the same rows.
    const service = fakeArcGISService({ total: 250, maxRecordCount: 100, honorsOffset: false });
    globalThis.fetch = service.fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
    });

    const features =
      useAppStore.getState().layers.find((l) => l.id === id)?.geojson?.features ?? [];
    assert.equal(features.length, 250);
    assert.deepEqual(
      features.map((feature) => feature.id),
      service.objectIds,
      "expected the ObjectID walk to assemble the layer without duplicates",
    );
    // Two offset pages were tried before the replay was spotted.
    assert.equal(service.queries.filter((url) => url.includes("resultOffset=")).length, 2);
  });

  // A refresh that re-fetched the stored `sourcePath` would send the unbounded
  // `where=1=1` query — exactly the request paging exists to avoid — and shrink
  // the layer to whatever one page the service happens to return.
  it("stores what a refresh needs to replay the paged download", async () => {
    const service = fakeArcGISService({ total: 2500, maxRecordCount: 1000 });
    globalThis.fetch = service.fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "url",
      url: SERVICE_URL,
      pageSize: 400,
      maxFeatures: 1600,
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.equal(layer?.metadata.sourceKind, "arcgis-feature-query");
    assert.equal(layer?.source.arcgisQueryUrl, `${SERVICE_URL}/query`);
    assert.equal(layer?.source.pageSize, 400);
    assert.equal(layer?.source.maxFeatures, 1600);
    // The token must still stay out of everything that gets saved.
    assert.equal(layer?.source.token, undefined);

    // Replaying from exactly those stored values reproduces the same layer.
    const replayed = await refreshArcGISFeatureLayer({
      queryUrl: String(layer?.source.arcgisQueryUrl),
      pageSize: Number(layer?.source.pageSize),
      maxFeatures: Number(layer?.source.maxFeatures),
    });
    assert.equal(replayed.features.length, 1600);
  });

  it("resolves a portal-item feature layer through the portal item URL", async () => {
    const serviceUrl = "https://example.com/arcgis/rest/services/Cities/FeatureServer/0";
    const fetchUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchUrls.push(url);
      if (url.includes("/content/items/")) {
        return jsonResponse({ url: serviceUrl });
      }
      return jsonResponse(url.includes("/query") ? QUERY_GEOJSON : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "portal-item",
      itemId: "abc123def456",
      name: "Cities",
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.ok(layer, "expected the portal-item feature layer to be added");
    assert.equal(layer.type, "geojson");
    assert.equal(layer.geojson?.features.length, 1);
    assert.deepEqual(fitBoundsCalls, [[-160, 18, -154, 23]]);
    // Assert the portal path was genuinely walked: the item metadata lookup and
    // a query against the resolved service URL both happened.
    assert.ok(
      fetchUrls.some((url) => url.includes("/content/items/abc123def456")),
      "expected portal item metadata to be fetched",
    );
    assert.ok(
      fetchUrls.some((url) => url.startsWith(`${serviceUrl}/query`)),
      "expected the resolved service URL to be queried",
    );
  });

  it("queries a map service layer registered as a Feature Service item", async () => {
    // City ArcGIS Server sites often register `MapServer/<n>` as a "Feature
    // Service" item; that layer answers the same GeoJSON queries.
    const serviceUrl = "https://example.gov/gisweb/rest/services/Boundaries/MapServer/2";
    const fetchUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchUrls.push(url);
      if (url.includes("/content/items/")) return jsonResponse({ url: `${serviceUrl}/` });
      return jsonResponse(url.includes("/query") ? QUERY_GEOJSON : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "portal-item",
      itemId: "fed456abc123",
      name: "Council Districts",
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.equal(layer?.type, "geojson");
    assert.equal(layer?.geojson?.features.length, 1);
    assert.ok(fetchUrls.some((url) => url.startsWith(`${serviceUrl}/query`)));
  });

  it("resolves the first feature layer of a MapServer root registered as a Feature Service item", async () => {
    const mapServerUrl = "https://livingatlas.esri.in/server/rest/services/Cities/Noida/MapServer";
    const fetchUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchUrls.push(url);
      if (url.includes("/content/items/")) return jsonResponse({ url: mapServerUrl });
      if (url.startsWith(`${mapServerUrl}?`)) {
        return jsonResponse({
          layers: [
            { id: 0, type: "Group Layer", subLayerIds: [1, 2] },
            { id: 1, type: "Raster Layer", subLayerIds: null },
            { id: 2, type: "Feature Layer", subLayerIds: null },
          ],
        });
      }
      return jsonResponse(url.includes("/query") ? QUERY_GEOJSON : LAYER_INFO);
    }) as typeof fetch;

    const id = await addArcGISLayer(app, {
      layerType: "feature",
      sourceType: "portal-item",
      itemId: "29a492c3a6174bffac6a37fd134b1756",
      name: "Noida City Boundary",
    });

    const layer = useAppStore.getState().layers.find((l) => l.id === id);
    assert.equal(layer?.type, "geojson");
    assert.equal(layer?.geojson?.features.length, 1);
    assert.ok(fetchUrls.some((url) => url.startsWith(`${mapServerUrl}/2/query`)));
  });
});

describe("loads of the visible area and the undo history", () => {
  type Area = [number, number, number, number];
  const WEST: Area = [0, 0, 1, 1];
  const MIDDLE: Area = [10, 0, 11, 1];
  const EAST: Area = [20, 0, 21, 1];
  const HALF_OF_WEST: Area = [0, 0, 0.5, 1];
  const COALESCE_MS = getHistoryCoalesceMs();
  /** Longer than any test: writes that follow each other are one step, as in the app. */
  const ONE_BURST = 60_000;

  /** What the service holds: two cities in each area, and two at the 180th meridian. */
  let cities: Feature[];
  /** How many pages of features it was asked for. */
  let queries: number;
  let fails: boolean;
  let pageSize: number;
  let ignoresOffset: boolean;
  let maxFeatures: number | undefined;
  let zoom: number;
  let firstPage: Promise<void>;
  let laterPages: Promise<void>;
  let layerInfo: Record<string, unknown>;
  let view: ReturnType<typeof fakeViewportMap>;
  let app: GeoLibreAppAPI;
  let id: string;

  const layer = () => useAppStore.getState().layers.find((entry) => entry.id === id)!;
  const names = (data: unknown) =>
    (data as FeatureCollection).features.map((feature) => feature.properties!.NAME);
  /** Check the features of the layer and the ones that saving edits compares them with. */
  const shows = (features: string[], baseline = features) => {
    assert.deepEqual(names(layer().geojson), features);
    assert.deepEqual(names(layer().metadata.arcgisEditBaseline), baseline);
  };
  const steps = () => useAppStore.temporal.getState().pastStates.length;

  const add = async (at: Area) => {
    view = fakeViewportMap(at);
    view.map.getZoom = () => zoom;
    id = await addArcGISLayer(app, {
      layerType: "feature",
      maxFeatures,
      sourceType: "url",
      url: SERVICE_URL,
    });
  };
  /** Add the layer, save the project and open it again. */
  const open = async (at: Area) => {
    await add(at);
    await settle();
    const saved = JSON.stringify(projectFromStore(useAppStore.getState()));
    useAppStore.getState().loadProject(parseProject(saved), null);
    restoreArcGISViewportLayers(app);
    await settle();
  };
  const pan = async (to: Area) => {
    view.setBounds(to);
    view.listeners.get("moveend")!();
    await settle();
  };
  const refresh = () => reloadArcGISViewportLayer(id, {});
  /** Refresh after the first city got a new name on the service. */
  const refreshNewName = async () => {
    cities[0].properties!.NAME = "New name";
    await refresh();
  };
  /** Let the service simplify shapes when it is asked from far out. */
  const simplifyShapes = () =>
    Object.assign(layerInfo, {
      geometryType: "esriGeometryPolyline",
      supportsCoordinatesQuantization: true,
    });
  /** Hold back every page but the first. Returns what lets them through. */
  const holdLaterPages = () => {
    let release = () => {};
    laterPages = new Promise((resolve) => (release = resolve));
    return async () => {
      release();
      await settle();
    };
  };
  const fade = () => useAppStore.getState().setLayerOpacity(id, 0.5);
  /** Undo that, along with what came after it. */
  const undoFade = () => {
    for (let left = steps(); left > 0 && layer().opacity !== 1; left -= 1) undo();
    assert.equal(layer().opacity, 1);
  };
  const rename = (from: string, to: string) => {
    const features = layer().geojson!.features.map((feature) =>
      feature.properties!.NAME === from
        ? { ...feature, properties: { ...feature.properties, NAME: to } }
        : feature,
    );
    useAppStore.getState().updateLayer(id, { geojson: { type: "FeatureCollection", features } });
  };

  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "ArcGIS" });
    cities = [
      ["Ansa", 0.2],
      ["Arlo", 0.8],
      ["Bree", 10.2],
      ["Bolt", 10.8],
      ["Cove", 20.2],
      ["Crag", 20.8],
      ["Dale", 179.5],
      ["Dorn", -179.5],
    ].map(([name, lng], index) => ({
      type: "Feature",
      id: index + 1,
      geometry: { type: "Point", coordinates: [Number(lng), 0.5] },
      properties: { OBJECTID: index + 1, NAME: name },
    }));
    queries = 0;
    fails = false;
    pageSize = 10;
    ignoresOffset = false;
    maxFeatures = undefined;
    zoom = 14;
    firstPage = Promise.resolve();
    laterPages = Promise.resolve();
    layerInfo = {
      ...VIEWPORT_LAYER_INFO,
      capabilities: "Query,Update",
      fields: [
        { name: "OBJECTID", type: "esriFieldTypeOID", editable: false },
        { name: "NAME", type: "esriFieldTypeString", length: 40 },
      ],
    };
    app = { getMap: () => view.map, fitBounds() {} } as unknown as GeoLibreAppAPI;
    setArcGISFetch(async (input, init) => {
      const url = new URL(String(input));
      const answer = (found: Feature[]) =>
        Response.json({ type: "FeatureCollection", features: found });
      if (url.pathname.endsWith("/applyEdits")) {
        const updates: { attributes: Record<string, unknown> }[] = JSON.parse(
          new URLSearchParams(String(init?.body)).get("updates")!,
        );
        for (const { attributes } of updates) {
          Object.assign(
            cities.find((city) => city.id === attributes.OBJECTID)!.properties!,
            attributes,
          );
        }
        return Response.json({ updateResults: updates.map(() => ({ success: true })) });
      }
      if (!url.pathname.endsWith("/query")) {
        return Response.json({ ...layerInfo, maxRecordCount: pageSize });
      }
      if (url.searchParams.has("returnExtentOnly")) {
        await laterPages;
        const extent = { xmin: 0, ymin: 0, xmax: 21, ymax: 1, spatialReference: { wkid: 4326 } };
        return Response.json({ extent });
      }
      const ids = url.searchParams.get("objectIds")?.split(",").map(Number);
      if (ids) return answer(cities.filter((city) => ids.includes(Number(city.id))));
      queries += 1;
      const offset = Number(url.searchParams.get("resultOffset") ?? "0");
      await (offset > 0 ? laterPages : firstPage);
      if (fails) return new Response("Forbidden", { status: 403 });
      const [west, , east] = url.searchParams.get("geometry")!.split(",").map(Number);
      const inView = cities.filter(({ geometry }) => {
        const [lng] = (geometry as Point).coordinates;
        return lng >= west && lng <= east;
      });
      const start = ignoresOffset ? 0 : offset;
      return answer(inView.slice(start, start + pageSize));
    });
  });

  afterEach(() => {
    setArcGISFetch(null);
    setHistoryCoalesceMs(COALESCE_MS);
    useAppStore.getState().newProject();
  });

  it("are no edits when a project opens and the map moves", async () => {
    await open(WEST);
    shows(["Ansa", "Arlo"]);
    for (const area of [MIDDLE, EAST, WEST, MIDDLE]) await pan(area);
    shows(["Bree", "Bolt"]);
    assert.equal(steps(), 0);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("add no step to those of adding the layer, and nor does an extent that comes late", async () => {
    // Only the service knows this projection, so the layer does not wait for its extent.
    layerInfo.extent = { ...LAYER_INFO.extent, spatialReference: { wkid: 102707 } };
    await add(WEST);
    fade();
    const before = steps();
    assert.equal(layer().metadata.bounds, undefined);
    await settle();
    shows(["Ansa", "Arlo"]);
    await pan(MIDDLE);
    assert.equal(steps(), before);
    undo();
    assert.equal(layer().opacity, 1);
    assert.deepEqual(layer().metadata.bounds, [0, 0, 21, 1]);
  });

  it("keep an extent that came late when an edit from before it is undone", async () => {
    layerInfo.extent = { ...LAYER_INFO.extent, spatialReference: { wkid: 102707 } };
    const release = holdLaterPages();
    await add(WEST);
    await settle();
    shows(["Ansa", "Arlo"]);
    fade();
    assert.equal(layer().metadata.bounds, undefined);
    await release();
    assert.deepEqual(layer().metadata.bounds, [0, 0, 21, 1]);
    undo();
    assert.equal(layer().opacity, 1);
    assert.deepEqual(layer().metadata.bounds, [0, 0, 21, 1]);
  });

  it("are no edits if they fail", async (t) => {
    t.mock.method(console, "error", () => {});
    await open(WEST);
    fails = true;
    await pan(MIDDLE);
    assert.ok(layer().connection?.lastError);
    fails = false;
    await pan(EAST);
    assert.equal(layer().connection?.lastError, null);
    assert.equal(steps(), 0);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("stay when edits from before them are undone and redone", async () => {
    await open(WEST);
    useAppStore.getState().setBasemapOpacity(0.5);
    // The metadata, where the baseline is, holds edits of the style as well.
    const bivariateChoropleth = { xField: "NAME" };
    const metadata = { ...layer().metadata, bivariateChoropleth };
    useAppStore.getState().updateLayer(id, { metadata });
    await pan(MIDDLE);
    useAppStore.getState().selectFeatures(["3"], "3");
    const asked = queries;
    const edits = [undo, undo, redo, redo].map((step) => {
      step();
      shows(["Bree", "Bolt"]);
      assert.deepEqual(useAppStore.getState().selectedFeatureIds, ["3"]);
      return [useAppStore.getState().basemapOpacity, layer().metadata.bivariateChoropleth];
    });
    assert.deepEqual(edits, [
      [0.5, undefined],
      [1, undefined],
      [0.5, undefined],
      [0.5, bivariateChoropleth],
    ]);
    await settle();
    assert.equal(queries, asked, "the features were there already");
  });

  it("still say that their shapes are simplified, as those cannot be edited", async () => {
    simplifyShapes();
    const simplified = () =>
      (layer().metadata.arcgisEditInfo as ArcGISEditInfo).geometryGeneralized;
    await open(WEST);
    fade();
    assert.ok(!simplified());
    zoom = 5;
    await pan(MIDDLE);
    undoFade();
    shows(["Bree", "Bolt"]);
    assert.equal(simplified(), true);
  });

  it("stay when an edit that was undone before them is redone", async () => {
    await open(WEST);
    fade();
    undo();
    await pan(MIDDLE);
    redo();
    assert.equal(layer().opacity, 0.5);
    shows(["Bree", "Bolt"]);
  });

  for (const [edit, change] of [
    ["a style edit", () => fade()],
    ["a feature edit, which stops them,", () => rename("Bree", "Renamed")],
  ] as const) {
    it(`are complete once ${edit} made between two of their pages is undone`, async () => {
      pageSize = 1;
      await open(WEST);
      const release = holdLaterPages();
      await pan(MIDDLE);
      shows(["Bree"]);
      change();
      await release();
      undo();
      await settle();
      assert.equal(layer().opacity, 1);
      shows(["Bree", "Bolt"]);
    });
  }

  it("stay complete when an edit made after a page failed is undone", async (t) => {
    t.mock.method(console, "error", () => {});
    pageSize = 1;
    await open(WEST);
    let release = holdLaterPages();
    await pan(MIDDLE);
    fails = true;
    await release();
    shows(["Bree"]);
    assert.ok(layer().connection?.lastError);
    fade();
    fails = false;
    release = holdLaterPages();
    await pan(MIDDLE);
    assert.equal(layer().connection?.lastError, null, "the service answers again");
    await release();
    undoFade();
    shows(["Bree", "Bolt"]);
  });

  it("keep the message of the last one when an edit is undone", async (t) => {
    t.mock.method(console, "error", () => {});
    await open(WEST);
    fails = true;
    await pan(MIDDLE);
    fade();
    fails = false;
    await pan(EAST);
    undoFade();
    shows(["Cove", "Crag"]);
    assert.ok(!layer().connection?.lastError, "that load worked");
    fade();
    fails = true;
    await pan(MIDDLE);
    undoFade();
    shows(["Cove", "Crag"]);
    assert.ok(layer().connection?.lastError, "this one did not");
  });

  it("follow when undo takes back the feature edit that held them up", async () => {
    await open(WEST);
    rename("Ansa", "Renamed");
    await pan(MIDDLE);
    shows(["Renamed", "Arlo"], ["Ansa", "Arlo"]);
    undo();
    await settle();
    shows(["Bree", "Bolt"]);
  });

  it("do not start from undo while the map moves, nor on a map that is gone", async () => {
    await open(WEST);
    rename("Ansa", "Renamed");
    await pan(MIDDLE);
    const asked = queries;
    view.map.isMoving = () => true;
    undo();
    await settle();
    redo();
    view.map.isMoving = () => false;
    view.map.getBounds = () => {
      throw new Error("The map was removed.");
    };
    undo();
    await settle();
    assert.equal(queries, asked);
    assert.ok(!layer().connection?.lastError);
    shows(["Ansa", "Arlo"]);
  });

  it("leave a redone feature edit the baseline it was made on", async () => {
    await open(WEST);
    const asked = queries;
    rename("Ansa", "Renamed");
    undo();
    await settle();
    assert.equal(queries, asked, "the map still shows the area of that load");
    await pan(MIDDLE);
    redo();
    await settle();
    shows(["Renamed", "Arlo"], ["Ansa", "Arlo"]);
    undo();
    await settle();
    shows(["Bree", "Bolt"]);
  });

  it("follow when undo goes back past a saved feature edit", async () => {
    await open(WEST);
    rename("Ansa", "Renamed");
    await saveArcGISLayerEdits(id);
    await pan(MIDDLE);
    shows(["Bree", "Bolt"]);
    const seen = new Set<string>();
    for (let left = steps(); left > 0; left -= 1) {
      undo();
      seen.add(`${names(layer().geojson)} / ${names(layer().metadata.arcgisEditBaseline)}`);
    }
    assert.deepEqual(
      [...seen],
      ["Bree,Bolt / Bree,Bolt", "Renamed,Arlo / Ansa,Arlo", "Ansa,Arlo / Ansa,Arlo"],
    );
    await settle();
    shows(["Bree", "Bolt"]);
  });

  it("are one step when the user asks for them with a refresh", async (t) => {
    t.mock.method(console, "error", () => {});
    await open(WEST);
    fails = true;
    await pan(WEST);
    fails = false;
    const before = steps();
    setHistoryCoalesceMs(ONE_BURST);
    await refreshNewName();
    assert.equal(steps(), before + 1);
    assert.equal(layer().connection?.lastError, null);
    undo();
    await settle();
    shows(["Ansa", "Arlo"]);
    redo();
    await settle();
    shows(["New name", "Arlo"]);
  });

  it("are taken back with a refresh that follows a save", async () => {
    await open(WEST);
    rename("Ansa", "Renamed");
    await saveArcGISLayerEdits(id);
    setHistoryCoalesceMs(ONE_BURST);
    cities[1].properties!.NAME = "New name";
    await refresh();
    shows(["Renamed", "New name"]);
    undo();
    await settle();
    shows(["Renamed", "Arlo"]);
  });

  it("are taken back with a refresh that follows a save through the desktop outbox", async () => {
    await open(WEST);
    // The outbox replaces the baseline itself.
    const baseline = layer().metadata.arcgisEditBaseline as FeatureCollection;
    const next = structuredClone(baseline);
    keepArcGISLoad(baseline, next);
    useAppStore
      .getState()
      .updateLayer(id, { metadata: { ...layer().metadata, arcgisEditBaseline: next } });
    setHistoryCoalesceMs(ONE_BURST);
    await refreshNewName();
    undo();
    shows(["Ansa", "Arlo"]);
  });

  // Opening the attribute table makes the map smaller, for example.
  for (const [when, change] of [
    ["before", async () => (await refreshNewName(), await pan(HALF_OF_WEST))],
    ["after", async () => (await pan(HALF_OF_WEST), await refreshNewName())],
    // The refresh then replaces the features of the larger map.
    ["just as", async () => (view.setBounds(HALF_OF_WEST), await refreshNewName())],
    // The loads for the smaller map then cut it short, and each other, and take its place.
    [
      "right before",
      async () => {
        const refreshed = refreshNewName();
        void pan(WEST);
        await refreshed;
        await pan(HALF_OF_WEST);
      },
    ],
  ] as const) {
    it(`are taken back with a refresh from ${when} the map got smaller`, async () => {
      await open(WEST);
      setHistoryCoalesceMs(ONE_BURST);
      await change();
      shows(["New name"]);
      const asked = queries;
      undo();
      assert.equal(names(layer().geojson)[0], "Ansa");
      redo();
      shows(["New name"]);
      await settle();
      assert.equal(queries, asked, "the features were there already");
    });
  }

  for (const [what, from, to, isTakenBack] of [
    ["zoomed in", WEST, [0.1, 0.1, 0.9, 0.9], true],
    // Its sides then move out a little.
    ["got lower on the globe", WEST, [-0.005, 0.1, 1.005, 0.9], true],
    ["moved west", WEST, [-0.02, 0, 0.98, 1], false],
    ["moved south", WEST, [0, -0.02, 1, 0.98], false],
    ["moved east", WEST, [0.02, 0, 1.02, 1], false],
    ["moved north", WEST, [0, 0.02, 1, 1.02], false],
    ["zoomed in on the 180th meridian", [179, 0, 181, 1], [179.1, 0.1, 180.9, 0.9], true],
    ["moved along the 180th meridian", [179, 0, 181, 1], [179.1, 0, 181.1, 1], false],
  ] as [string, Area, Area, boolean][]) {
    it(`are ${isTakenBack ? "" : "not "}taken back with a refresh once the map ${what}`, async () => {
      await open(from);
      const older = names(layer().geojson);
      assert.equal(older.length, 2);
      setHistoryCoalesceMs(ONE_BURST);
      for (const city of cities) city.properties!.NAME += " (new)";
      await refresh();
      zoom = 15;
      await pan(to);
      undo();
      shows(isTakenBack ? older : older.map((name) => `${name} (new)`));
    });
  }

  it("add no step of their own to a refresh that they cut short after its first page", async () => {
    pageSize = 1;
    await open(WEST);
    const release = holdLaterPages();
    void refreshNewName();
    await settle();
    shows(["New name"]);
    assert.equal(steps(), 1);
    await pan(WEST);
    await release();
    shows(["New name", "Arlo"]);
    assert.equal(steps(), 1);
    undo();
    shows(["Ansa", "Arlo"]);
  });

  it("are no step with an automatic refresh that replaces no features", async () => {
    pageSize = 1;
    const [ansa, arlo] = cities.splice(0, 2);
    await open(WEST);
    const refreshByTimer = () => reloadArcGISViewportLayer(id, { automatic: true });
    await refreshByTimer();
    // The first features, in two pages.
    cities.unshift(ansa, arlo);
    await refreshByTimer();
    shows(["Ansa", "Arlo"]);
    // The next ones, from a load that cuts the refresh short.
    await pan([5, 0, 6, 1]);
    shows([]);
    void refreshByTimer();
    await pan(MIDDLE);
    shows(["Bree", "Bolt"]);
    assert.equal(steps(), 0);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("are one step with a refresh by hand that finds the first features", async () => {
    const found = cities.splice(0, 2);
    await open(WEST);
    cities.unshift(...found);
    setHistoryCoalesceMs(ONE_BURST);
    await refresh();
    shows(["Ansa", "Arlo"]);
    assert.equal(steps(), 1);
    undo();
    shows([]);
    redo();
    shows(["Ansa", "Arlo"]);
  });

  for (const isCutShort of [false, true]) {
    it(`are one step with an automatic refresh that replaces features${isCutShort ? ", also when they cut it short" : ""}`, async () => {
      await open(WEST);
      setHistoryCoalesceMs(ONE_BURST);
      cities[0].properties!.NAME = "New name";
      const refreshed = reloadArcGISViewportLayer(id, { automatic: true });
      if (isCutShort) await pan(WEST);
      await refreshed;
      shows(["New name", "Arlo"]);
      assert.equal(steps(), 1);
      undo();
      shows(["Ansa", "Arlo"]);
    });
  }

  it("are one step with a refresh whose pages come in slowly", async () => {
    pageSize = 1;
    await open(WEST);
    const release = holdLaterPages();
    for (const city of cities) city.properties!.NAME += " (new)";
    const refreshed = refresh();
    await settle();
    shows(["Ansa (new)"]);
    await release();
    await refreshed;
    shows(["Ansa (new)", "Arlo (new)"]);
    assert.equal(steps(), 1);
    undo();
    shows(["Ansa", "Arlo"]);
    redo();
    shows(["Ansa (new)", "Arlo (new)"]);
  });

  it("do not bring back a refresh that is undone between two of its pages", async () => {
    pageSize = 1;
    await open(WEST);
    const release = holdLaterPages();
    const refreshed = refreshNewName();
    await settle();
    shows(["New name"]);
    undo();
    await release();
    await refreshed;
    shows(["Ansa", "Arlo"]);
    assert.equal(steps(), 0);
    assert.equal(useAppStore.temporal.getState().futureStates.length, 1);
    await pan(MIDDLE);
    shows(["Bree", "Bolt"]);
  });

  it("go on with a refresh when an edit made between two of its pages is undone", async () => {
    pageSize = 1;
    await open(WEST);
    const release = holdLaterPages();
    const refreshed = refreshNewName();
    await settle();
    fade();
    undo();
    await release();
    await refreshed;
    shows(["New name", "Arlo"]);
    assert.equal(useAppStore.temporal.getState().futureStates.length, 1);
    undo();
    shows(["Ansa", "Arlo"]);
  });

  for (const [where, area] of [
    ["the same area", WEST],
    ["another area", MIDDLE],
  ] as const) {
    it(`leave a feature edit to redo that is undone during a refresh of ${where}`, async () => {
      pageSize = 1;
      await open(WEST);
      let release = () => {};
      firstPage = new Promise((resolve) => (release = resolve));
      const refreshed = refreshNewName();
      await settle();
      rename("Ansa", "Renamed");
      await pan(area);
      undo();
      await settle();
      release();
      await refreshed;
      await settle();
      assert.equal(useAppStore.temporal.getState().futureStates.length, 1);
      shows(area === WEST ? ["New name", "Arlo"] : ["Bree", "Bolt"]);
      redo();
      shows(["Renamed", "Arlo"], ["Ansa", "Arlo"]);
    });
  }

  it("do not take the place of a refresh that its caller called off", async () => {
    await open(WEST);
    rename("Ansa", "Renamed");
    await pan(MIDDLE);
    undo();
    await settle();
    shows(["Bree", "Bolt"]);
    const caller = new AbortController();
    const refreshed = reloadArcGISViewportLayer(id, { signal: caller.signal });
    caller.abort();
    await pan(EAST);
    await refreshed;
    shows(["Cove", "Crag"]);
    assert.equal(steps(), 0);
    assert.equal(useAppStore.temporal.getState().futureStates.length, 1);
  });

  it("add no step after a refresh that failed", async () => {
    await open(WEST);
    fails = true;
    await assert.rejects(refresh()!);
    fails = false;
    await pan(MIDDLE);
    shows(["Bree", "Bolt"]);
    assert.equal(steps(), 0);
  });

  it("are not taken back with a refresh that completed them", async (t) => {
    t.mock.method(console, "error", () => {});
    pageSize = 1;
    await open(WEST);
    const release = holdLaterPages();
    await pan(MIDDLE);
    fails = true;
    await release();
    shows(["Bree"]);
    fails = false;
    setHistoryCoalesceMs(ONE_BURST);
    await refresh();
    undo();
    shows(["Bree", "Bolt"]);
  });

  for (const [what, prepare] of [
    ["had simplified shapes", () => simplifyShapes()],
    ["were cut off at the limit", () => (maxFeatures = 1)],
    ["were cut off by the service", () => ((pageSize = 1), (ignoresOffset = true))],
  ] as const) {
    it(`are not taken back with a refresh on a closer view if they ${what}`, async () => {
      prepare();
      zoom = 5;
      await open(WEST);
      setHistoryCoalesceMs(ONE_BURST);
      await refreshNewName();
      await pan(HALF_OF_WEST);
      undo();
      assert.equal(names(layer().geojson)[0], "Ansa", "the zoom is still the same");
      redo();
      zoom = 6;
      await pan([0.5, 0, 1, 1]);
      undo();
      shows(["Arlo"]);
    });
  }

  it("stay when an edit made on older features of the same area is undone", async () => {
    await open(WEST);
    useAppStore.getState().setBasemapOpacity(0.5);
    fade();
    cities[0].properties!.NAME = "New name";
    await pan(HALF_OF_WEST);
    undo();
    shows(["New name"]);
    await pan(WEST);
    undo();
    assert.equal(useAppStore.getState().basemapOpacity, 1);
    shows(["New name", "Arlo"]);
  });

  it("stay when an edit made after a refresh is undone, also if one of them was cut short", async () => {
    pageSize = 1;
    await open(WEST);
    await refreshNewName();
    fade();
    cities[0].properties!.NAME = "Newer name";
    const release = holdLaterPages();
    await pan(MIDDLE);
    shows(["Bree"]);
    await pan(WEST);
    await release();
    shows(["Newer name", "Arlo"]);
    undo();
    assert.equal(layer().opacity, 1);
    shows(["Newer name", "Arlo"]);
  });

  it("stay when an edit from before them is undone after a refresh", async () => {
    await open(WEST);
    setHistoryCoalesceMs(ONE_BURST);
    fade();
    cities[0].properties!.NAME = "Middle name";
    await pan(HALF_OF_WEST);
    await refreshNewName();
    shows(["New name"]);
    undo();
    shows(["Middle name"]);
    undo();
    assert.equal(layer().opacity, 1);
    shows(["Middle name"]);
    redo();
    shows(["Middle name"]);
    redo();
    shows(["New name"]);
  });

  it("stay when an edit from before a refresh of another area is undone and redone", async () => {
    await open(WEST);
    fade();
    await pan(MIDDLE);
    setHistoryCoalesceMs(ONE_BURST);
    await refresh();
    cities[0].properties!.NAME = "New name";
    await pan(WEST);
    assert.equal(steps(), 2);
    for (const [step, opacity] of [
      [undo, 0.5],
      [undo, 1],
      [redo, 0.5],
      [redo, 0.5],
      [undo, 0.5],
      [undo, 1],
    ] as const) {
      step();
      assert.equal(layer().opacity, opacity);
      shows(["New name", "Arlo"]);
    }
  });

  it("stay when a refresh from before them is undone", async () => {
    await open(WEST);
    await refreshNewName();
    await pan(MIDDLE);
    for (let left = steps(); left > 0; left -= 1) {
      undo();
      shows(["Bree", "Bolt"]);
    }
  });
});

it("keeps pending viewport edits and their baseline when the map moves", async () => {
  useAppStore.setState({ layers: [] });
  const viewport = fakeViewportMap([-160, 18, -154, 23]);
  let queries = 0;
  setArcGISFetch(async (input) => {
    if (String(input).includes("/query")) {
      queries++;
      return Response.json({ type: "FeatureCollection", features: [viewportFeature(1)] });
    }
    return Response.json(VIEWPORT_LAYER_INFO);
  });
  try {
    const id = await addArcGISLayer(
      { getMap: () => viewport.map, fitBounds() {} } as unknown as GeoLibreAppAPI,
      { layerType: "feature", sourceType: "url", url: SERVICE_URL, maxFeatures: 1 },
    );
    await settle();
    const before = useAppStore.getState().layers.find((l) => l.id === id)!;
    const edited = structuredClone(before.geojson!);
    edited.features[0].properties!.NAME = "Pending";
    useAppStore.getState().updateLayer(id, { geojson: edited });
    const requestsBeforePan = queries;
    viewport.setBounds([10, 20, 15, 25]);
    viewport.listeners.get("moveend")!();
    await settle();
    assert.equal(queries, requestsBeforePan);
    const after = useAppStore.getState().layers.find((l) => l.id === id)!;
    assert.deepEqual(after.geojson, edited);
    assert.deepEqual(after.metadata.arcgisEditBaseline, before.metadata.arcgisEditBaseline);
    assert.deepEqual(await reloadArcGISViewportLayer(id), edited);
  } finally {
    useAppStore.setState({ layers: [] });
    setArcGISFetch(null);
  }
});
