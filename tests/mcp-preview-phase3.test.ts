import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  parseProject,
  redactCredentials,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import {
  arcgisLayerOrigins,
  buildArcGISExportTileUrl,
  buildArcGISFeatureQueryUrl,
  classifyArcGISPreviewLayer,
  discoverArcGISVectorTileLayer,
  loadArcGISFeatureLayer,
  MAX_ARCGIS_PREVIEW_FEATURES,
  needsArcGISVectorTileDiscovery,
  normalizeArcGISRasterLayer,
} from "../apps/geolibre-mcp-app/src/arcgis-preview";
import {
  attachGraticulePreview,
  buildGraticuleGeoJson,
  extractPreviewGraticuleConfig,
  formatGraticuleLat,
  formatGraticuleLon,
  GRATICULE_PREVIEW_LABEL_LAYER_ID,
  GRATICULE_PREVIEW_LINE_LAYER_ID,
  GRATICULE_PREVIEW_LINE_SOURCE_ID,
} from "../apps/geolibre-mcp-app/src/graticule-preview";
import { getPreviewLayerBounds } from "../apps/geolibre-mcp-app/src/layer-inspector";
import {
  createNetworkConsent,
  type PreviewToolTransport,
} from "../apps/geolibre-mcp-app/src/network-consent";
import {
  attachPreviewControls,
  CoordinatesPreviewControl,
  extractPreviewBookmarks,
  formatCoordinateReadout,
  planPreviewControls,
  renderBookmarksPanel,
} from "../apps/geolibre-mcp-app/src/preview-controls";
import {
  handlePreviewEscapeKey,
  nextPreviewDrawerState,
  preserveContainersFocus,
  renderPreviewDrawers,
  renderPreviewToolbar,
} from "../apps/geolibre-mcp-app/src/preview-toolbar";
import {
  hasCredentialedRemoteGeoJsonUrl,
  loadRemoteGeoJsonLayer,
  normalizeGeoJsonPayload,
  remoteGeoJsonUrl,
} from "../apps/geolibre-mcp-app/src/remote-geojson-preview";
import {
  applyBookmarkLayerVisibility,
  filterIdentifyItemsAfterHide,
  findErrorLayer,
  flyToBookmarkCamera,
  needsAsyncLayerDiscovery,
  resolveAsyncPreviewLayer,
} from "../apps/geolibre-mcp-app/src/render-helpers";
import {
  classifyPreviewLayer,
  normalizePreviewLayer,
  previewOrigins,
  unsupportedContent,
} from "../apps/geolibre-mcp-app/src/unsupported-content";
import "./helpers/dom";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeLayer(type: GeoLibreLayer["type"], extra: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: extra.id ?? `${type}-1`,
    name: extra.name ?? type,
    type,
    visible: true,
    opacity: 1,
    source: { type: "geojson" },
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...extra,
  };
}

function makeProject(
  layers: GeoLibreLayer[] = [],
  extra: Record<string, unknown> = {},
): GeoLibreProject {
  return parseProject(
    JSON.stringify({
      version: "0.2.0",
      name: "Phase 3 Preview",
      mapView: { center: [-98, 39], zoom: 4 },
      basemapVisible: false,
      layers,
      ...extra,
    }),
  );
}

function createConsentHarness(response: (url: URL) => unknown | Promise<unknown>) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const panel = document.createElement("section");
  document.body.append(panel);
  const transport: PreviewToolTransport = async (params) => {
    const args = params.arguments as Record<string, unknown>;
    calls.push({ name: params.name, args });
    if (params.name === "approve_map_origin") {
      return {
        structuredContent: { grant: `grant-${String(args.origin)}`, expiresIn: 300 },
      } as never;
    }
    if (params.name === "fetch_map_resource") {
      const value = await response(new URL(String(args.url)));
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const bytes = new TextEncoder().encode(text);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return {
        structuredContent: { data: btoa(binary), mimeType: "application/json" },
      } as never;
    }
    return { structuredContent: { closed: true } } as never;
  };
  const consent = createNetworkConsent(panel, "preview-p3", transport, () => {}, []);
  cleanups.push(async () => {
    await consent.dispose();
    panel.remove();
  });
  return {
    panel,
    calls,
    consent,
    async click(action: "allow" | "block") {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const button = panel.querySelector<HTMLButtonElement>(
        `button[data-consent-action="${action}"]`,
      );
      assert.ok(button, `expected consent ${action} button`);
      button.click();
    },
  };
}

describe("MCP preview Phase 3: consent-gated fetchJson & remote GeoJSON", () => {
  it("gates fetchJson behind origin consent, rejects blocked/invalid/credentialed URLs, and never uses browser fetch", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("browser fetch must not be used");
    };
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });

    const harness = createConsentHarness(() => ({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "A" },
          geometry: { type: "Point", coordinates: [1, 2] },
        },
      ],
    }));

    const pending = harness.consent.fetchJson("https://geo.example.test/points.geojson");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(harness.calls.length, 0);
    await harness.click("allow");
    const payload = await pending;
    assert.equal((payload as { type: string }).type, "FeatureCollection");
    assert.equal(harness.calls.filter((c) => c.name === "approve_map_origin").length, 1);
    assert.equal(harness.calls.filter((c) => c.name === "fetch_map_resource").length, 1);

    const blocked = harness.consent.fetchJson("https://blocked.example.test/data.geojson");
    const rejected = assert.rejects(blocked, /declined/);
    await harness.click("block");
    await rejected;
    assert.equal(
      harness.calls.filter((c) => c.args.origin === "https://blocked.example.test").length,
      0,
    );

    await assert.rejects(
      harness.consent.fetchJson("https://user:pass@geo.example.test/secret.geojson"),
      /credential-bearing/,
    );
    await assert.rejects(harness.consent.fetchJson("file:///etc/passwd"), /cannot fetch file:/);

    const aborted = new AbortController();
    aborted.abort(new DOMException("Cancelled", "AbortError"));
    await assert.rejects(
      harness.consent.fetchJson("https://geo.example.test/points.geojson", aborted.signal),
      /Cancelled/,
    );
  });

  it("classifies, discovers origins for, validates, and loads remote GeoJSON URL layers", async () => {
    const remoteLayer = makeLayer("geojson", {
      id: "parks-url",
      name: "Parks",
      source: { type: "geojson", data: "https://data.example.test/parks.geojson" },
    });
    const wfsLayer = makeLayer("geojson", {
      id: "wfs-url",
      name: "States WFS",
      source: {
        type: "geojson",
        url: "https://wfs.example.test/geoserver/wfs?service=WFS&request=GetFeature",
      },
      metadata: { service: "wfs", sourceKind: "wfs-getfeature" },
    });
    const credentialed = makeLayer("geojson", {
      id: "secret-geo",
      name: "Private GeoJSON",
      source: { type: "geojson", data: "https://data.example.test/private.geojson?token=abc" },
    });
    const localGeo = makeLayer("geojson", {
      id: "local-geo",
      name: "Local GeoJSON",
      source: { type: "geojson", data: "file:///Users/me/data.geojson" },
    });
    const pluginVector = makeLayer("geojson", {
      id: "duckdb-vec",
      name: "GeoParquet",
      source: { type: "geojson", url: "https://data.example.test/data.parquet" },
      metadata: { sourceKind: "maplibre-gl-vector", externalNativeLayer: true },
    });

    assert.equal(remoteGeoJsonUrl(remoteLayer), "https://data.example.test/parks.geojson");
    assert.equal(classifyPreviewLayer(remoteLayer).kind, "remote-geojson");
    assert.equal(classifyPreviewLayer(wfsLayer).kind, "remote-geojson");
    assert.equal(hasCredentialedRemoteGeoJsonUrl(credentialed), true);
    assert.equal(classifyPreviewLayer(credentialed).kind, null);
    assert.match(
      classifyPreviewLayer(credentialed).unsupportedReason ?? "",
      /credentials or tokens/i,
    );
    assert.equal(classifyPreviewLayer(localGeo).kind, null);
    assert.match(classifyPreviewLayer(localGeo).unsupportedReason ?? "", /desktop-local/i);
    assert.equal(classifyPreviewLayer(pluginVector).kind, null);

    const project = makeProject([remoteLayer, wfsLayer, credentialed, localGeo, pluginVector]);
    assert.deepEqual(previewOrigins(project), [
      "https://data.example.test",
      "https://wfs.example.test",
    ]);

    const normalizedFeature = normalizeGeoJsonPayload({
      type: "Feature",
      properties: { city: "Knoxville" },
      geometry: { type: "Point", coordinates: [-83.92, 35.96] },
    });
    assert.equal(normalizedFeature.features.length, 1);

    const normalizedGeom = normalizeGeoJsonPayload({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    });
    assert.equal(normalizedGeom.features[0]?.geometry.type, "Polygon");
    assert.throws(() => normalizeGeoJsonPayload({ type: "NotGeoJSON" }), /not a valid GeoJSON/);

    const resolved = await loadRemoteGeoJsonLayer(
      remoteLayer,
      async () => ({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: 7,
            properties: { park: "Smokies" },
            geometry: { type: "Point", coordinates: [-83.5, 35.6] },
          },
        ],
      }),
      new AbortController().signal,
    );
    assert.equal(resolved.geojson?.features.length, 1);
    assert.deepEqual(getPreviewLayerBounds(resolved), [-83.5, 35.6, -83.5, 35.6]);

    const elevated = {
      ...remoteLayer,
      style: { ...DEFAULT_LAYER_STYLE, elevation3dEnabled: true },
    };
    await assert.rejects(
      loadRemoteGeoJsonLayer(
        elevated,
        async () => ({
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
              geometry: { type: "Point", coordinates: [-83.5, 35.6, 500] },
            },
          ],
        }),
        new AbortController().signal,
      ),
      /3D elevation/,
    );
  });
});

describe("MCP preview Phase 3: public ArcGIS REST services", () => {
  it("supports public MapServer, ImageServer, VectorTileServer, and FeatureServer layers while blocking auth/portal/raw/unsupported", async () => {
    const savedMapServer = makeLayer("raster", {
      id: "saved-mapserver",
      name: "Saved MapServer",
      source: {
        type: "raster",
        tiles: [
          "https://gis.example.test/arcgis/rest/services/Land/MapServer/export?bbox={bbox-epsg-3857}&f=image",
        ],
        tileSize: 256,
      },
      metadata: {
        arcgisLayerType: "map-service",
        arcgisSourceType: "url",
        hasAccessToken: false,
        sourceKind: "arcgis-map-service",
      },
    });
    assert.equal(classifyArcGISPreviewLayer(savedMapServer), null);
    assert.equal(classifyPreviewLayer(savedMapServer).kind, "native");

    const arcgisMapServer = makeLayer("arcgis", {
      id: "arcgis-mapserver",
      name: "Hydro MapServer",
      source: {
        type: "raster",
        url: "https://gis.example.test/arcgis/rest/services/Hydro/MapServer",
      },
      metadata: { arcgisLayerType: "map-service", arcgisSublayers: "0,2", hasAccessToken: false },
    });
    assert.equal(classifyPreviewLayer(arcgisMapServer).kind, "arcgis-raster");
    const normalizedMap = normalizePreviewLayer(arcgisMapServer, "arcgis-raster");
    assert.equal(normalizedMap.type, "raster");
    assert.match(
      String((normalizedMap.source as { tiles?: string[] }).tiles?.[0]),
      /\/export\?.*layers=show%3A0%2C2/,
    );
    assert.match(
      buildArcGISExportTileUrl("https://gis.example.test/arcgis/rest/services/Dem/ImageServer", {
        image: true,
        renderingRule: '{"rasterFunction":"Hillshade"}',
      }),
      /\/exportImage\?.*renderingRule=/,
    );
    const indexedMapUrl = buildArcGISExportTileUrl(
      "https://gis.example.test/arcgis/rest/services/Hydro/MapServer/3",
      { image: false },
    );
    assert.match(indexedMapUrl, /\/MapServer\/export\?/);
    assert.match(indexedMapUrl, /layers=show%3A3/);

    const preResolvedVts = makeLayer("arcgis", {
      id: "vts-saved",
      name: "World Basemap VTS",
      source: {
        type: "vector",
        layerType: "vector-tile",
        url: "https://vts.example.test/arcgis/rest/services/World/VectorTileServer",
        arcgisSources: {
          "vts-saved-source-0-esri": {
            type: "vector",
            tiles: ["https://tiles.example.test/World/tile/{z}/{y}/{x}.pbf"],
          },
        },
        arcgisLayers: [
          {
            id: "vts-saved-layer-0-roads",
            type: "line",
            source: "vts-saved-source-0-esri",
            "source-layer": "roads",
          },
        ],
      },
      metadata: {
        arcgisLayerType: "vector-tile",
        arcgisSourceType: "url",
        externalNativeLayer: true,
        hasAccessToken: false,
        nativeLayerIds: ["vts-saved-layer-0-roads"],
        sourceIds: ["vts-saved-source-0-esri"],
      },
    });
    assert.equal(classifyPreviewLayer(preResolvedVts).kind, "arcgis-vector-tile");
    assert.equal(needsArcGISVectorTileDiscovery(preResolvedVts), false);
    assert.deepEqual(arcgisLayerOrigins(preResolvedVts), [
      "https://vts.example.test",
      "https://tiles.example.test",
    ]);

    const urlOnlyVts = makeLayer("arcgis", {
      id: "vts-url",
      name: "Streets VTS",
      source: {
        type: "vector",
        url: "https://vts2.example.test/arcgis/rest/services/Streets/VectorTileServer",
      },
      metadata: { arcgisLayerType: "vector-tile", hasAccessToken: false },
    });
    assert.equal(classifyPreviewLayer(urlOnlyVts).kind, "arcgis-vector-tile");
    assert.equal(needsArcGISVectorTileDiscovery(urlOnlyVts), true);

    const discoveredVts = await discoverArcGISVectorTileLayer(
      urlOnlyVts,
      async (url) => {
        if (url.endsWith("/VectorTileServer?f=json")) {
          return {
            defaultStyles: "resources/styles",
            tiles: ["tile/{z}/{y}/{x}.pbf"],
            copyrightText: "Public GIS",
            fullExtent: {
              xmin: -20037508.34,
              ymin: -20037508.34,
              xmax: 20037508.34,
              ymax: 20037508.34,
              spatialReference: { latestWkid: 3857 },
            },
          };
        }
        return {
          sources: { esri: { type: "vector", url: "../../" } },
          layers: [{ id: "roads", type: "line", source: "esri", "source-layer": "road" }],
        };
      },
      new AbortController().signal,
    );
    assert.equal(needsArcGISVectorTileDiscovery(discoveredVts), false);
    assert.equal((discoveredVts.metadata.nativeLayerIds as string[]).length, 1);
    assert.ok(Array.isArray(discoveredVts.metadata.bounds));

    const featureLayer = makeLayer("geojson", {
      id: "fs-empty",
      name: "Public Parcels",
      source: {
        type: "geojson",
        arcgisQueryUrl:
          "https://fs.example.test/arcgis/rest/services/Parcels/FeatureServer/0/query",
        maxFeatures: 5000,
      },
      geojson: { type: "FeatureCollection", features: [] },
      metadata: { sourceKind: "arcgis-feature-query", viewportLoading: true },
    });
    assert.equal(classifyPreviewLayer(featureLayer).kind, "arcgis-feature");
    const query = buildArcGISFeatureQueryUrl(featureLayer);
    assert.ok(query);
    assert.equal(query.maxFeatures, MAX_ARCGIS_PREVIEW_FEATURES);
    assert.match(query.url, /f=geojson/);
    assert.match(query.url, /outSR=4326/);

    const loadedFeature = await loadArcGISFeatureLayer(
      featureLayer,
      async () => ({
        type: "FeatureCollection",
        exceededTransferLimit: true,
        features: [
          {
            type: "Feature",
            properties: { parcelId: "P-1" },
            geometry: { type: "Point", coordinates: [-84, 36] },
          },
        ],
      }),
      new AbortController().signal,
    );
    assert.equal(loadedFeature.truncated, true);
    assert.equal(loadedFeature.featureCount, 1);
    assert.equal(loadedFeature.layer.type, "geojson");

    await assert.rejects(
      loadArcGISFeatureLayer(
        featureLayer,
        async () => ({ error: { code: 499, message: "Token Required" } }),
        new AbortController().signal,
      ),
      /requires authentication/i,
    );

    const authMap = makeLayer("raster", {
      id: "auth-map",
      name: "Auth MapServer",
      source: {
        type: "raster",
        tiles: ["https://priv.example.test/MapServer/export?bbox={bbox-epsg-3857}&f=image"],
      },
      metadata: { arcgisLayerType: "map-service", hasAccessToken: true },
    });
    const tokenUrl = makeLayer("arcgis", {
      id: "token-url",
      name: "Token FeatureServer",
      source: { type: "geojson", url: "https://priv.example.test/FeatureServer/0?token=secret" },
    });
    const portalItem = makeLayer("arcgis", {
      id: "portal-item",
      name: "Portal Item",
      source: { type: "vector", itemId: "abc123" },
      metadata: { arcgisLayerType: "vector-tile", arcgisSourceType: "portal-item" },
    });
    const rawLerc = makeLayer("raster", {
      id: "raw-lerc",
      name: "Raw LERC",
      source: { type: "raster", tiles: ["https://gis.example.test/ImageServer/tile/{z}/{y}/{x}"] },
      metadata: { arcgisLayerType: "image-service", arcgisRawTiles: true },
    });
    const bareFeatureRoot = makeLayer("arcgis", {
      id: "bare-fs",
      name: "Bare FeatureServer",
      source: {
        type: "geojson",
        url: "https://gis.example.test/arcgis/rest/services/X/FeatureServer",
      },
    });
    const sceneServer = makeLayer("arcgis", {
      id: "scene",
      name: "Scene",
      source: {
        type: "vector",
        url: "https://gis.example.test/arcgis/rest/services/City/SceneServer",
      },
    });

    assert.match(classifyPreviewLayer(authMap).unsupportedReason ?? "", /authentication/i);
    assert.match(classifyPreviewLayer(tokenUrl).unsupportedReason ?? "", /authentication/i);
    assert.match(classifyPreviewLayer(portalItem).unsupportedReason ?? "", /portal items/i);
    assert.match(classifyPreviewLayer(rawLerc).unsupportedReason ?? "", /raw tiled/i);
    assert.match(classifyPreviewLayer(bareFeatureRoot).unsupportedReason ?? "", /specific layer/i);
    assert.match(classifyPreviewLayer(sceneServer).unsupportedReason ?? "", /not supported/i);

    const project = makeProject([
      arcgisMapServer,
      preResolvedVts,
      featureLayer,
      authMap,
      tokenUrl,
      portalItem,
    ]);
    assert.deepEqual(previewOrigins(project), [
      "https://gis.example.test",
      "https://vts.example.test",
      "https://tiles.example.test",
      "https://fs.example.test",
    ]);

    const planned = {
      layer: featureLayer,
      kind: "arcgis-feature" as const,
      anchorId: "fs-empty-preview-anchor",
    };
    assert.equal(needsAsyncLayerDiscovery(planned, new Map()), true);
    const resolvedAsync = await resolveAsyncPreviewLayer(planned, {
      fetchJson: async () => ({
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      }),
      signal: new AbortController().signal,
    });
    assert.equal(resolvedAsync.resolved.type, "geojson");

    // findErrorLayer resolves discovered ArcGIS VectorTileServer sourceIds.
    const discoveredMap = new Map<string, GeoLibreLayer>([[urlOnlyVts.id, discoveredVts]]);
    const discoveredSourceId = (discoveredVts.metadata.sourceIds as string[])[0];
    assert.equal(
      findErrorLayer({ sourceId: discoveredSourceId }, [urlOnlyVts], discoveredMap)?.id,
      urlOnlyVts.id,
    );
    assert.equal(normalizeArcGISRasterLayer(arcgisMapServer).type, "raster");
  });
});

describe("MCP preview Phase 3: controls, coordinates, bookmarks, and graticule", () => {
  it("honors configured map controls and omits only genuinely unrendered controls", () => {
    const supportedOnly = makeProject([], {
      interaction: {
        controls: {
          scale: { visible: true, unit: "imperial" },
          navigation: true,
          compass: true,
          globe: true,
          fullscreen: true,
          coordinates: true,
          bookmark: true,
        },
      },
    });
    const plan = planPreviewControls(supportedOnly);
    assert.equal(plan.scale.enabled, true);
    assert.equal(plan.scale.unit, "imperial");
    assert.equal(plan.showZoom, true);
    assert.equal(plan.showCompass, true);
    assert.equal(plan.globe, true);
    assert.equal(plan.fullscreen, true);
    assert.equal(plan.coordinates, true);
    assert.equal(plan.bookmarkOpenOnStart, true);
    assert.deepEqual(plan.unrenderedControls, []);
    assert.deepEqual(unsupportedContent(supportedOnly), []);

    const mixed = makeProject([], {
      interaction: {
        controls: {
          scale: true,
          search: true,
          measure: { visible: true, distanceUnit: "feet" },
          minimap: false,
        },
      },
    });
    assert.deepEqual(planPreviewControls(mixed).unrenderedControls, ["search", "measure"]);
    const notices = unsupportedContent(mixed);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /search, measure/);

    const added: Array<{ control: unknown; position: string }> = [];
    const removed: unknown[] = [];
    const stubMap = {
      addControl(control: unknown, position: string) {
        added.push({ control, position });
      },
      removeControl(control: unknown) {
        removed.push(control);
      },
    };
    const attached = attachPreviewControls(stubMap as never, supportedOnly);
    assert.ok(added.some((entry) => entry.control instanceof CoordinatesPreviewControl));
    assert.equal(added.length, 5);
    attached.dispose();
    assert.equal(removed.length, 5);

    // CoordinatesPreviewControl updates on mousemove and resets on mouseleave.
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const canvas = document.createElement("canvas");
    const coordsCtrl = new CoordinatesPreviewControl();
    const coordEl = coordsCtrl.onAdd({
      getCenter: () => ({ lng: -83.9207, lat: 35.9606 }),
      getCanvas: () => canvas,
      on: (evt: string, fn: (...args: unknown[]) => void) => listeners.set(evt, fn),
      off: (evt: string) => listeners.delete(evt),
    } as never);
    assert.equal(coordEl.textContent, formatCoordinateReadout(-83.9207, 35.9606));
    listeners.get("mousemove")?.({ lngLat: { lng: 190, lat: 45 } });
    assert.equal(coordEl.textContent, formatCoordinateReadout(-170, 45));
    canvas.dispatchEvent(new Event("mouseleave"));
    assert.equal(coordEl.textContent, formatCoordinateReadout(-83.9207, 35.9606));
    coordsCtrl.onRemove();
    assert.equal(listeners.size, 0);
  });

  it("extracts and renders read-only bookmarks from project and legacy plugin states", () => {
    const project = makeProject(
      [
        makeLayer("geojson", {
          id: "layer-a",
          geojson: { type: "FeatureCollection", features: [] },
        }),
        makeLayer("geojson", {
          id: "layer-b",
          visible: false,
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
      {
        bookmarkGroups: [{ id: "g1", name: "Cities", collapsed: false }],
        bookmarks: [
          {
            id: "b1",
            name: "Knoxville",
            lng: -83.92,
            lat: 35.96,
            zoom: 12,
            pitch: 15,
            bearing: 30,
            createdAt: 1,
            groupId: "g1",
            extra: { visibleLayerIds: ["layer-b"] },
          },
        ],
      },
    );
    // Attach a legacy pluginStates.components bookmark too.
    (project as unknown as { plugins: Record<string, unknown> }).plugins = {
      manifestUrls: [],
      activePluginIds: ["maplibre-gl-components"],
      mapControlPositions: {},
      settings: {},
      pluginStates: {
        components: {
          bookmarks: [
            {
              id: "b2",
              name: "Legacy Spot",
              lng: -74.0,
              lat: 40.7,
              zoom: 11,
              pitch: 0,
              bearing: 0,
            },
          ],
        },
      },
    };

    const bookmarks = extractPreviewBookmarks(project);
    assert.equal(bookmarks.length, 2);
    assert.equal(bookmarks[0]?.groupName, "Cities");
    assert.deepEqual(bookmarks[0]?.visibleLayerIds, ["layer-b"]);
    assert.equal(bookmarks[1]?.name, "Legacy Spot");

    // Components plugin with no unrendered settings produces no plugin warning.
    assert.deepEqual(unsupportedContent(project), []);

    const toolbar = document.createElement("div");
    const inspector = document.createElement("aside");
    const bookmarksEl = document.createElement("aside");
    const legend = document.createElement("aside");
    document.body.append(toolbar, inspector, bookmarksEl, legend);
    cleanups.push(() => {
      toolbar.remove();
      inspector.remove();
      bookmarksEl.remove();
      legend.remove();
    });

    let toggled = 0;
    renderPreviewToolbar(
      toolbar,
      {
        visible: true,
        layerCount: 2,
        layersOpen: false,
        hasLegend: false,
        legendOpen: false,
        bookmarkCount: bookmarks.length,
        bookmarksOpen: true,
        blockedOriginCount: 0,
        dismissedNoticeCount: 0,
        compact: false,
      },
      {
        onToggleLayers: () => {},
        onToggleLegend: () => {},
        onToggleBookmarks: () => {
          toggled += 1;
        },
        onResetView: () => {},
        onReviewConnections: () => {},
        onShowNotices: () => {},
      },
    );
    const bmBtn = toolbar.querySelector<HTMLButtonElement>(
      'button[data-toolbar-action="bookmarks"]',
    );
    assert.ok(bmBtn);
    bmBtn.click();
    assert.equal(toggled, 1);

    const selected: string[] = [];
    renderBookmarksPanel(bookmarksEl, bookmarks, {
      onSelect: (bm) => selected.push(bm.id),
      onClose: () => {},
    });
    assert.ok(bookmarksEl.textContent?.includes("Cities"));
    const itemBtn = bookmarksEl.querySelector<HTMLButtonElement>('button[data-bookmark-id="b1"]');
    assert.ok(itemBtn);
    itemBtn.click();
    assert.deepEqual(selected, ["b1"]);

    // Verify camera jump and client-side visibility application.
    let eased: unknown;
    flyToBookmarkCamera({ easeTo: (opts) => (eased = opts) }, bookmarks[0]!);
    assert.deepEqual((eased as { center: number[] }).center, [-83.92, 35.96]);

    const vis = new Map<string, boolean>([
      ["layer-a", true],
      ["layer-b", false],
    ]);
    applyBookmarkLayerVisibility(
      project.layers.map((layer) => ({
        layer,
        kind: "native" as const,
        anchorId: `${layer.id}-anchor`,
      })),
      vis,
      bookmarks[0]!.visibleLayerIds,
      (id, v) => {
        vis.set(id, v);
        return true;
      },
    );
    assert.equal(vis.get("layer-a"), false);
    assert.equal(vis.get("layer-b"), true);

    // Drawer transitions, drawers helper, focus guard, and Escape handling.
    const nextState = nextPreviewDrawerState(
      { layersOpen: true, bookmarksOpen: false, legendOpen: true, legendCollapsed: false },
      "bookmarks",
      true,
    );
    assert.deepEqual(nextState, {
      layersOpen: false,
      bookmarksOpen: true,
      legendOpen: false,
      legendCollapsed: false,
    });

    let closedBookmarks = false;
    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    assert.equal(
      handlePreviewEscapeKey(esc, {
        consentHidden: true,
        closePopup: () => false,
        layersOpen: false,
        bookmarksOpen: true,
        legendOpen: false,
        closeLayers: () => {},
        closeBookmarks: () => {
          closedBookmarks = true;
        },
        closeLegend: () => {},
        toolbarEl: toolbar,
      }),
      true,
    );
    assert.equal(closedBookmarks, true);

    preserveContainersFocus([inspector, bookmarksEl, legend], () => {
      renderPreviewDrawers({
        inspectorEl: inspector,
        bookmarksEl,
        legendEl: legend,
        toolbarEl: toolbar,
        project,
        visibilityById: vis,
        discoveredBounds: new Map(),
        legendModel: null,
        bookmarks,
        layersOpen: false,
        bookmarksOpen: true,
        legendOpen: false,
        legendCollapsed: false,
        onToggleVisibility: () => true,
        onZoomToLayer: () => true,
        onResetView: () => {},
        onCloseLayers: () => {},
        onSelectBookmark: () => {},
        onCloseBookmarks: () => {},
        onToggleLegendCollapsed: () => {},
        onCloseLegend: () => {},
        onAnnounce: () => {},
      });
    });
    assert.equal(bookmarksEl.hidden, false);
    assert.deepEqual(
      filterIdentifyItemsAfterHide([{ layer: { id: "a" } }, { layer: { id: "b" } }], "a"),
      [{ layer: { id: "b" } }],
    );
  });

  it("generates pure-math graticule gridlines, preserves safe settings across redaction, and scopes plugin notices", () => {
    const project = makeProject([], {
      plugins: {
        manifestUrls: [],
        activePluginIds: ["maplibre-gl-graticule"],
        mapControlPositions: {},
        settings: {
          "maplibre-gl-graticule": {
            spacingMode: "fixed",
            spacingDegrees: 10,
            lineColor: "#0f0",
            lineWidth: 2,
            lineOpacity: 0.6,
            lineDashed: true,
            showLabels: true,
            labelFormat: "dms",
            labelEdges: "all",
            secretToken: "should-be-stripped",
          },
        },
      },
    });

    // Credential redaction keeps visual graticule settings and drops unknown keys.
    const redacted = redactCredentials(project);
    const savedSettings = redacted.plugins?.settings?.["maplibre-gl-graticule"] as Record<
      string,
      unknown
    >;
    assert.equal(savedSettings.spacingDegrees, 10);
    assert.equal(savedSettings.lineDashed, true);
    assert.equal("secretToken" in savedSettings, false);

    // No omitted-plugins notice when only graticule is active.
    assert.deepEqual(unsupportedContent(redacted), []);

    const config = extractPreviewGraticuleConfig(redacted);
    assert.ok(config);
    assert.equal(config.settings.lineColor, "#00ff00");
    assert.equal(config.settings.spacingMode, "fixed");

    const grid = buildGraticuleGeoJson(
      { west: 170, south: -20, east: -170, north: 20 },
      config.settings,
    );
    assert.equal(grid.step, 10);
    assert.ok(grid.lines.features.length > 0);
    assert.ok(grid.labels.features.length > 0);
    assert.equal(formatGraticuleLon(-180, 10, "dms"), "180°00'00\"W");
    assert.equal(formatGraticuleLat(10, 10, "dd"), "10°N");

    // Attach graticule on a blank style (no glyphs): adds line layer, skips symbol labels safely.
    const sources = new Map<string, { setData: (d: unknown) => void; data: unknown }>();
    const layers = new Map<string, unknown>();
    const mapListeners = new Map<string, () => void>();
    const stubMap = {
      isStyleLoaded: () => true,
      getStyle: () => ({ layers: [] }),
      getBounds: () => ({
        getWest: () => -20,
        getSouth: () => -10,
        getEast: () => 20,
        getNorth: () => 10,
      }),
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: { data: unknown }) => {
        const src = {
          data: spec.data,
          setData(next: unknown) {
            src.data = next;
          },
        };
        sources.set(id, src);
      },
      removeSource: (id: string) => sources.delete(id),
      getLayer: (id: string) => layers.get(id),
      addLayer: (spec: { id: string }) => layers.set(spec.id, spec),
      removeLayer: (id: string) => layers.delete(id),
      on: (evt: string, fn: () => void) => mapListeners.set(evt, fn),
      off: (evt: string) => mapListeners.delete(evt),
    };
    const handle = attachGraticulePreview(stubMap as never, config.settings);
    assert.ok(sources.has(GRATICULE_PREVIEW_LINE_SOURCE_ID));
    assert.ok(layers.has(GRATICULE_PREVIEW_LINE_LAYER_ID));
    assert.equal(layers.has(GRATICULE_PREVIEW_LABEL_LAYER_ID), false);
    handle.refresh();
    handle.dispose();
    assert.equal(layers.size, 0);
    assert.equal(sources.size, 0);

    // UTM graticule + another unrendered plugin report accurate, scoped notices.
    const mixedPlugins = makeProject([], {
      plugins: {
        manifestUrls: [],
        activePluginIds: ["maplibre-gl-graticule", "maplibre-gl-time-slider"],
        mapControlPositions: {},
        settings: { "maplibre-gl-graticule": { gridType: "utm" } },
      },
    });
    const mixedNotices = unsupportedContent(mixedPlugins);
    assert.ok(mixedNotices.some((note) => note.includes("UTM") && note.includes("geographic")));
    assert.ok(
      mixedNotices.some(
        (note) =>
          note.includes("maplibre-gl-time-slider") && !note.includes("maplibre-gl-graticule"),
      ),
    );
  });

  it("handles review edge cases across remote GeoJSON, ArcGIS snapshots, coordinates, and graticule", async () => {
    // 1. Non-HTTP(S) GeoJSON URLs (relative path, ftp://) report missing inline GeoJSON data, not native.
    const relativeGeo = makeLayer("geojson", {
      id: "rel-geo",
      name: "Relative GeoJSON",
      source: { type: "geojson", data: "cities.geojson" },
    });
    const ftpGeo = makeLayer("geojson", {
      id: "ftp-geo",
      name: "FTP GeoJSON",
      source: { type: "geojson", url: "ftp://files.example.test/cities.geojson" },
    });
    assert.equal(classifyPreviewLayer(relativeGeo).kind, null);
    assert.match(
      classifyPreviewLayer(relativeGeo).unsupportedReason ?? "",
      /missing inline GeoJSON/,
    );
    assert.equal(classifyPreviewLayer(ftpGeo).kind, null);
    assert.match(classifyPreviewLayer(ftpGeo).unsupportedReason ?? "", /missing inline GeoJSON/);

    // 2. Non-URL source.data does not shadow a valid public source.url.
    const fallbackUrlGeo = makeLayer("geojson", {
      id: "fallback-geo",
      name: "Fallback GeoJSON",
      source: {
        type: "geojson",
        data: "cities.geojson",
        url: "https://data.example.test/cities.geojson",
      },
    });
    assert.equal(remoteGeoJsonUrl(fallbackUrlGeo), "https://data.example.test/cities.geojson");
    assert.equal(classifyPreviewLayer(fallbackUrlGeo).kind, "remote-geojson");

    // 3. Malformed remote GeoJSON geometries are rejected before mounting.
    assert.throws(
      () => normalizeGeoJsonPayload({ type: "Polygon", coordinates: ["a"] }),
      /not a valid GeoJSON/,
    );
    assert.throws(
      () => normalizeGeoJsonPayload({ type: "Point", coordinates: [] }),
      /not a valid GeoJSON/,
    );
    assert.throws(
      () => normalizeGeoJsonPayload({ type: "Point", coordinates: [Number.NaN, 1] }),
      /not a valid GeoJSON/,
    );

    // 4. Saved inline GeoJSON with ArcGIS metadata but no arcgisQueryUrl renders natively.
    const inlineArcgisSnapshot = makeLayer("geojson", {
      id: "arcgis-inline-snap",
      name: "Saved ArcGIS Snapshot",
      source: { type: "geojson" },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { name: "Oak" },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
        ],
      },
      metadata: { sourceKind: "arcgis-feature-query", arcgisLayerType: "feature" },
    });
    assert.equal(classifyArcGISPreviewLayer(inlineArcgisSnapshot), null);
    assert.equal(classifyPreviewLayer(inlineArcgisSnapshot).kind, "native");

    // 5. FeatureServer exact maxFeatures count is not misreported as truncated; maxFeatures+1 slices and flags truncation.
    const cappedFeatureLayer = makeLayer("geojson", {
      id: "fs-exact",
      name: "Exact Parcels",
      source: {
        type: "geojson",
        arcgisQueryUrl:
          "https://fs.example.test/arcgis/rest/services/Parcels/FeatureServer/0/query",
        maxFeatures: 2,
      },
      geojson: { type: "FeatureCollection", features: [] },
      metadata: { sourceKind: "arcgis-feature-query" },
    });
    const exactQuery = buildArcGISFeatureQueryUrl(cappedFeatureLayer);
    assert.ok(exactQuery?.url.includes("resultRecordCount=3"));
    const pt = (x: number) => ({
      type: "Feature",
      properties: { id: x },
      geometry: { type: "Point", coordinates: [x, x] },
    });
    const exactResult = await loadArcGISFeatureLayer(
      cappedFeatureLayer,
      async () => ({ type: "FeatureCollection", features: [pt(1), pt(2)] }),
      new AbortController().signal,
    );
    assert.equal(exactResult.truncated, false);
    assert.equal(exactResult.featureCount, 2);

    const overResult = await loadArcGISFeatureLayer(
      cappedFeatureLayer,
      async () => ({ type: "FeatureCollection", features: [pt(1), pt(2), pt(3)] }),
      new AbortController().signal,
    );
    assert.equal(overResult.truncated, true);
    assert.equal(overResult.featureCount, 2);
    assert.equal(overResult.layer.geojson?.features.length, 2);

    // 6. CoordinatesPreviewControl keeps center updates working across moveend and mouseleave.
    let center = { lng: 10, lat: 20 };
    const coordListeners = new Map<string, (...args: unknown[]) => void>();
    const coordCanvas = document.createElement("canvas");
    const coordsCtrl = new CoordinatesPreviewControl();
    const coordEl = coordsCtrl.onAdd({
      getCenter: () => center,
      getCanvas: () => coordCanvas,
      on: (evt: string, fn: (...args: unknown[]) => void) => coordListeners.set(evt, fn),
      off: (evt: string) => coordListeners.delete(evt),
    } as never);
    assert.equal(coordEl.textContent, formatCoordinateReadout(10, 20));
    center = { lng: 15, lat: 25 };
    coordListeners.get("moveend")?.();
    assert.equal(coordEl.textContent, formatCoordinateReadout(15, 25));
    coordListeners.get("mousemove")?.({ lngLat: { lng: 1, lat: 2 } });
    assert.equal(coordEl.textContent, formatCoordinateReadout(1, 2));
    center = { lng: 30, lat: 40 };
    coordListeners.get("moveend")?.();
    assert.equal(coordEl.textContent, formatCoordinateReadout(1, 2));
    coordCanvas.dispatchEvent(new Event("mouseleave"));
    assert.equal(coordEl.textContent, formatCoordinateReadout(30, 40));
    center = { lng: 50, lat: 60 };
    coordListeners.get("moveend")?.();
    assert.equal(coordEl.textContent, formatCoordinateReadout(50, 60));
    coordsCtrl.onRemove();

    // 7. Graticule widens tiny fixed spacing evenly across the viewport, emits notices, and renders while isStyleLoaded() is false.
    const tinyFixed = buildGraticuleGeoJson(
      { west: 0, south: 0, east: 10, north: 10 },
      {
        gridType: "geographic",
        spacingMode: "fixed",
        spacingDegrees: 0.001,
        lineColor: "#6b7280",
        lineWidth: 1,
        lineOpacity: 0.75,
        lineDashed: false,
        showLabels: true,
        labelFormat: "dd",
        labelEdges: "left-bottom",
        labelColor: "#374151",
        labelSize: 11,
      },
    );
    assert.equal(tinyFixed.coarsened, true);
    assert.ok(tinyFixed.step > 0.001);
    const maxLon = Math.max(
      ...tinyFixed.lines.features
        .filter((f) => f.properties?.axis === "meridian")
        .map((f) => Number(f.properties?.value)),
    );
    assert.ok(
      maxLon >= 9.9,
      `expected meridians to span full 0..10 viewport, got maxLon=${maxLon}`,
    );

    const graticuleNotices: string[] = [];
    const gSources = new Map<string, { setData: (d: unknown) => void; data: unknown }>();
    const gLayers = new Map<string, unknown>();
    const gListeners = new Map<string, () => void>();
    let styleReady = false;
    const deferredMap = {
      isStyleLoaded: () => false,
      getStyle: () => (styleReady ? { layers: [] } : undefined),
      getBounds: () => ({
        getWest: () => 0,
        getSouth: () => 0,
        getEast: () => 10,
        getNorth: () => 10,
      }),
      getSource: (id: string) => gSources.get(id),
      addSource: (id: string, spec: { data: unknown }) => {
        const src = {
          data: spec.data,
          setData(next: unknown) {
            src.data = next;
          },
        };
        gSources.set(id, src);
      },
      removeSource: (id: string) => gSources.delete(id),
      getLayer: (id: string) => gLayers.get(id),
      addLayer: (spec: { id: string }) => gLayers.set(spec.id, spec),
      removeLayer: (id: string) => gLayers.delete(id),
      on: (evt: string, fn: () => void) => gListeners.set(evt, fn),
      off: (evt: string) => gListeners.delete(evt),
    };
    const deferredHandle = attachGraticulePreview(
      deferredMap as never,
      {
        gridType: "geographic",
        spacingMode: "fixed",
        spacingDegrees: 0.001,
        lineColor: "#6b7280",
        lineWidth: 1,
        lineOpacity: 0.75,
        lineDashed: false,
        showLabels: true,
        labelFormat: "dd",
        labelEdges: "left-bottom",
        labelColor: "#374151",
        labelSize: 11,
      },
      { onNotice: (msg) => graticuleNotices.push(msg) },
    );
    assert.equal(gLayers.size, 0);
    assert.ok(gListeners.has("idle"));
    styleReady = true;
    gListeners.get("idle")?.();
    assert.ok(gLayers.has(GRATICULE_PREVIEW_LINE_LAYER_ID));
    assert.equal(gListeners.has("idle"), false);
    assert.ok(graticuleNotices.some((n) => n.includes("spacing was widened")));
    assert.ok(graticuleNotices.some((n) => n.includes("no text glyphs")));
    deferredHandle.dispose();
    assert.equal(gListeners.size, 0);
  });
});
