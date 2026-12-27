import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";
import {
  clampLayerRefreshIntervalMs,
  createEmptyProject,
  getHistoryCoalesceMs,
  MAX_LAYER_REFRESH_INTERVAL_MS,
  MAX_LAYER_REFRESH_INTERVAL_SECONDS,
  MIN_LAYER_REFRESH_INTERVAL_MS,
  MIN_LAYER_REFRESH_INTERVAL_SECONDS,
  nextSourceReloadRevision,
  normalizeLayerConnection,
  normalizeSourceReloadRevision,
  parseProject,
  redo,
  serializeProject,
  setHistoryCoalesceMs,
  undo,
  validateLayerRefreshIntervalSeconds,
  type GeoLibreLayer,
  type LayerGroup,
} from "@geolibre/core";
import { planSignature } from "../packages/map/src/arcgis-engine-layers";
import { compileArcgisLayer } from "../packages/map/src/arcgis-layers";
import { needsRebuild } from "../packages/map/src/cesium-layer-rebuild";
import { mapboxSourceNeedsRebuild } from "../packages/map/src/mapbox-engine";
import { compileMapboxLayer } from "../packages/map/src/gl-style-compiler";
import { syncRasterTileLayer } from "../packages/map/src/layer-sync-tiles";
import { restoreArcGISViewportLayers } from "../packages/plugins/src/plugins/arcgis-layer";
import {
  ADOPTED_VECTOR_SOURCE_KIND,
  adoptVectorControlLayers,
  VECTOR_SOURCE_KIND,
  type VectorAdoptionControl,
} from "../packages/plugins/src/plugins/vector-layer-sync";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import { geojsonLayer } from "./helpers/layer-fixtures";

// The vector control and DuckDB do not run in Node. One stand-in reloads any file, the other finds
// no rows.
const standIns: Record<string, string> = {
  "@geolibre/plugins/maplibre-vector": `
    export const reloadVectorControlLayer = async () => ({ featureCount: 1 });
    export const replayVectorControlLayerById = async () => undefined;`,
  "./sql-workspace": `
    export const runSqlQuery = async () => ({
      geojson: { type: "FeatureCollection", features: [] },
    });`,
};
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier in standIns
      ? {
          url: `data:text/javascript,${encodeURIComponent(standIns[specifier])}`,
          shortCircuit: true,
        }
      : nextResolve(specifier, context),
});

const originalFetch = globalThis.fetch;
const originalCoalesceMs = getHistoryCoalesceMs();
afterEach(() => {
  globalThis.fetch = originalFetch;
  setHistoryCoalesceMs(originalCoalesceMs);
});

const {
  getLayerRefreshConfig,
  getRefreshFailureLayerPatch,
  isLayerEffectivelyVisible,
  isRefreshableLayer,
  isRefreshBlockedByPendingEdits,
  isTileRefreshLayer,
  layerHasPendingEdits,
  refreshGeoJsonLayer,
  setLayerRefreshConfig,
  supportsAutoRefresh,
  supportsRefreshFailurePolicy,
} = await import("../apps/geolibre-desktop/src/lib/layer-refresh");
const { restoreLocalFileLayers } =
  await import("../apps/geolibre-desktop/src/lib/restore-local-layers");
const { restoreRemoteGeoJsonLayers } =
  await import("../apps/geolibre-desktop/src/lib/restore-remote-geojson-layers");
const { sqlQueryLayerMetadata } = await import("../apps/geolibre-desktop/src/lib/sql-query-layer");
const { fetchStartupLayerData } = await import("../apps/geolibre-desktop/src/lib/startup-layers");
const { parseCustomRefreshIntervalMs } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/layer-panel-utils");
const { useLayerRefresh } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/useLayerRefresh");
const { RefreshSettingsDialog, useRefreshSettingsDialog } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/RefreshSettingsDialog");

function makeCollection(label: string): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "feat-1",
        properties: { label },
        geometry: { type: "Point", coordinates: [10, 45] },
      },
    ],
  };
}

function makeDynamicGeoJsonLayer(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return geojsonLayer({
    id: "dyn-geojson",
    name: "Live Feed",
    source: { type: "geojson", url: "https://example.test/live.geojson" },
    metadata: { sourceKind: "geojson-url" },
    geojson: makeCollection("initial"),
    ...patch,
  });
}

function makeWmsLayer(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    ...geojsonLayer({ id: "dyn-wms", name: "Weather Radar" }),
    type: "wms",
    geojson: undefined,
    source: {
      type: "raster",
      url: "https://example.test/wms",
      tiles: [
        "https://example.test/wms?service=WMS&request=GetMap&layers=radar&bbox={bbox-epsg-3857}&width=256&height=256",
      ],
      tileSize: 256,
    },
    metadata: { service: "wms" },
    ...patch,
  };
}

describe("layer refresh interval validation and project normalization", () => {
  it("validates whole-second refresh intervals against min and max bounds", () => {
    assert.deepEqual(validateLayerRefreshIntervalSeconds(MIN_LAYER_REFRESH_INTERVAL_SECONDS), {
      ok: true,
      seconds: 1,
      intervalMs: 1_000,
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(MAX_LAYER_REFRESH_INTERVAL_SECONDS), {
      ok: true,
      seconds: 86_400,
      intervalMs: 86_400_000,
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(0), {
      ok: false,
      reason: "out-of-range",
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(-5), {
      ok: false,
      reason: "out-of-range",
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(MAX_LAYER_REFRESH_INTERVAL_SECONDS + 1), {
      ok: false,
      reason: "out-of-range",
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(1.5), {
      ok: false,
      reason: "invalid",
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(Number.NaN), {
      ok: false,
      reason: "invalid",
    });
    assert.deepEqual(validateLayerRefreshIntervalSeconds(Number.POSITIVE_INFINITY), {
      ok: false,
      reason: "invalid",
    });
  });

  it("clamps millisecond intervals and parses custom seconds input strictly", () => {
    assert.equal(clampLayerRefreshIntervalMs(0), 0);
    assert.equal(clampLayerRefreshIntervalMs(-100), 0);
    assert.equal(clampLayerRefreshIntervalMs(Number.NaN), 0);
    assert.equal(clampLayerRefreshIntervalMs(250), MIN_LAYER_REFRESH_INTERVAL_MS);
    assert.equal(clampLayerRefreshIntervalMs(999_999_999), MAX_LAYER_REFRESH_INTERVAL_MS);

    assert.equal(parseCustomRefreshIntervalMs("1"), 1_000);
    assert.equal(parseCustomRefreshIntervalMs("45"), 45_000);
    assert.equal(parseCustomRefreshIntervalMs("86400"), 86_400_000);
    assert.equal(parseCustomRefreshIntervalMs(""), null);
    assert.equal(parseCustomRefreshIntervalMs("0"), null);
    assert.equal(parseCustomRefreshIntervalMs("-10"), null);
    assert.equal(parseCustomRefreshIntervalMs("2.5"), null);
    assert.equal(parseCustomRefreshIntervalMs("86401"), null);
    assert.equal(parseCustomRefreshIntervalMs("0x10"), null);
    assert.equal(parseCustomRefreshIntervalMs("1e2"), null);
    assert.equal(parseCustomRefreshIntervalMs("+10"), null);
    assert.equal(parseCustomRefreshIntervalMs("abc"), null);
  });

  it("normalizes persisted connection records when parsing a project", () => {
    assert.equal(normalizeLayerConnection(null, "l1"), undefined);
    assert.equal(normalizeLayerConnection("invalid", "l1"), undefined);
    assert.equal(normalizeLayerConnection([], "l1"), undefined);

    assert.deepEqual(
      normalizeLayerConnection(
        {
          layerId: "stale-other-id",
          interval: 200_000,
          lastSyncedAt: "2026-08-01T12:00:00.000Z",
          lastError: "",
          onFailure: "unknown",
        },
        "owner-id",
      ),
      {
        layerId: "owner-id",
        interval: MAX_LAYER_REFRESH_INTERVAL_SECONDS,
        lastSyncedAt: "2026-08-01T12:00:00.000Z",
        lastError: null,
        onFailure: "keep-last",
      },
    );

    const project = createEmptyProject("Refresh Test");
    project.layers = [
      makeDynamicGeoJsonLayer({
        id: "clamped",
        connection: {
          layerId: "clamped",
          interval: 0.25,
          lastSyncedAt: "2026-08-01T12:00:00.000Z",
          lastError: "Gateway timeout",
          onFailure: "clear",
        },
      }),
      makeDynamicGeoJsonLayer({
        id: "invalid-interval",
        connection: {
          layerId: "invalid-interval",
          interval: -10,
          lastSyncedAt: null,
          lastError: null,
          onFailure: "keep-last",
        },
      }),
    ];
    const parsed = parseProject(serializeProject(project));
    assert.deepEqual(parsed.layers[0].connection, {
      layerId: "clamped",
      interval: MIN_LAYER_REFRESH_INTERVAL_SECONDS,
      lastSyncedAt: "2026-08-01T12:00:00.000Z",
      lastError: "Gateway timeout",
      onFailure: "clear",
    });
    assert.equal(parsed.layers[1].connection?.interval, null);
  });

  it("clamps oversized and huge finite intervals (e.g. 1e308) without overflowing", () => {
    const layer = makeDynamicGeoJsonLayer();
    const patch = setLayerRefreshConfig(layer, {
      enabled: true,
      intervalMs: MAX_LAYER_REFRESH_INTERVAL_MS * 10,
    });
    assert.equal(patch.connection?.interval, MAX_LAYER_REFRESH_INTERVAL_SECONDS);
    assert.deepEqual(getLayerRefreshConfig({ ...layer, ...patch }), {
      enabled: true,
      intervalMs: MAX_LAYER_REFRESH_INTERVAL_MS,
    });

    const normalizedHuge = normalizeLayerConnection(
      {
        layerId: "huge",
        interval: 1e308,
        lastSyncedAt: null,
        lastError: null,
        onFailure: "keep-last",
      },
      "huge",
    );
    assert.equal(normalizedHuge?.interval, MAX_LAYER_REFRESH_INTERVAL_SECONDS);

    assert.deepEqual(
      getLayerRefreshConfig(
        makeDynamicGeoJsonLayer({
          connection: {
            layerId: "huge",
            interval: 1e308,
            lastSyncedAt: null,
            lastError: null,
            onFailure: "keep-last",
          },
        }),
      ),
      { enabled: true, intervalMs: MAX_LAYER_REFRESH_INTERVAL_MS },
    );

    assert.equal(
      normalizeLayerConnection(
        {
          layerId: "inf",
          interval: Number.POSITIVE_INFINITY,
          lastSyncedAt: null,
          lastError: null,
          onFailure: "keep-last",
        },
        "inf",
      )?.interval,
      null,
    );
  });

  it("wraps source reload revisions cleanly", () => {
    assert.equal(normalizeSourceReloadRevision(undefined), 0);
    assert.equal(normalizeSourceReloadRevision(-3), 0);
    assert.equal(nextSourceReloadRevision(0), 1);
    assert.equal(nextSourceReloadRevision(Number.MAX_SAFE_INTEGER), 1);
  });
});

describe("dynamic tile sources, visibility, and pending edits detection", () => {
  it("recognizes supported dynamic tile and service layers without offering clear-on-failure", () => {
    const wms = makeWmsLayer();
    const wmts: GeoLibreLayer = {
      ...wms,
      id: "dyn-wmts",
      type: "wmts",
      source: { type: "raster", url: "https://example.test/wmts", tiles: [] },
    };
    const xyz: GeoLibreLayer = {
      ...wms,
      id: "dyn-xyz",
      type: "xyz",
      source: {
        type: "raster",
        url: "https://example.test/short",
        tiles: ["geolibre-xyz://short/{z}/{x}/{y}.png"],
      },
    };
    const arcgisMapServer: GeoLibreLayer = {
      ...wms,
      id: "dyn-arcgis",
      type: "arcgis",
      source: {
        type: "raster",
        tiles: ["https://example.test/arcgis/rest/services/Live/MapServer/tile/{z}/{y}/{x}"],
      },
    };
    const arcgisFeatureServer = makeDynamicGeoJsonLayer({
      id: "dyn-arcgis-features",
      source: {
        type: "geojson",
        url: "https://example.test/arcgis/rest/services/Live/FeatureServer/0/query?where=1%3D1&f=geojson",
      },
      metadata: { sourceKind: "arcgis-feature-query" },
    });
    const vectorTiles: GeoLibreLayer = {
      ...wms,
      id: "dyn-vt",
      type: "vector-tiles",
      source: { type: "vector", url: "https://example.test/tiles.json" },
    };
    const localRaster: GeoLibreLayer = {
      ...wms,
      id: "local-raster",
      type: "raster",
      source: { type: "raster", tiles: ["blob:https://app.local/1234"] },
    };
    const basemapOverlay: GeoLibreLayer = {
      ...wms,
      id: "basemap",
      type: "xyz",
      metadata: { sourceKind: "maplibre-basemap-control", externalNativeLayer: true },
    };

    const desktopWms: GeoLibreLayer = {
      ...wms,
      id: "dyn-desktop-wms",
      source: {
        type: "raster",
        tiles: [
          `geolibre-wms://tile?url=${encodeURIComponent("https://example.test/wms?service=WMS&request=GetMap&layers=radar")}`,
        ],
        tileSize: 256,
      },
    };
    const invalidDesktopWms: GeoLibreLayer = {
      ...wms,
      id: "bad-desktop-wms",
      source: {
        type: "raster",
        tiles: [`geolibre-wms://tile?url=${encodeURIComponent("file:///tmp/local.tif")}`],
        tileSize: 256,
      },
    };

    for (const candidate of [wms, desktopWms, wmts, xyz, vectorTiles]) {
      assert.equal(isTileRefreshLayer(candidate), true, `${candidate.id} is tile-refreshable`);
      assert.equal(isRefreshableLayer(candidate), true, `${candidate.id} is refreshable`);
      assert.equal(supportsAutoRefresh(candidate), true, `${candidate.id} supports auto-refresh`);
      assert.equal(
        supportsRefreshFailurePolicy(candidate),
        false,
        `${candidate.id} does not offer clear-on-failure`,
      );
    }

    assert.equal(isTileRefreshLayer(invalidDesktopWms), false);
    assert.equal(isRefreshableLayer(invalidDesktopWms), false);

    // ArcGIS tile layers are drawn by a plugin that does not read sourceReloadRevision;
    // ArcGIS FeatureServer layers refresh via the paged feature query path instead.
    assert.equal(isTileRefreshLayer(arcgisMapServer), false);
    assert.equal(isRefreshableLayer(arcgisMapServer), false);
    assert.equal(isRefreshableLayer(arcgisFeatureServer), true);
    assert.equal(supportsAutoRefresh(arcgisFeatureServer), true);

    assert.equal(isTileRefreshLayer(localRaster), false);
    assert.equal(isRefreshableLayer(localRaster), false);
    assert.equal(isTileRefreshLayer(basemapOverlay), false);
    assert.equal(isRefreshableLayer(basemapOverlay), false);
  });

  it("forwards abort signals into paged OGC API Features refreshes", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify(makeCollection("ogc")), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const ogcLayer = makeDynamicGeoJsonLayer({
      source: {
        type: "geojson",
        url: "https://example.test/ogc/collections/roads/items",
        baseUrl: "https://example.test/ogc",
        collectionId: "roads",
        maxFeatures: 50,
      },
      metadata: { sourceKind: "ogc-features-items" },
    });

    await refreshGeoJsonLayer(ogcLayer, { signal: controller.signal });
    assert.ok(seenSignal, "fetch received an abort signal");
    assert.equal(seenSignal.aborted, false);
    controller.abort();
    assert.equal(seenSignal.aborted, true, "caller abort propagates to OGC fetch signal");
  });

  it("refuses to overwrite edited features when adopting a replayed vector-control layer", async () => {
    useAppStore.getState().newProject({ name: "Adopted pending edit guard" });
    const edited = makeDynamicGeoJsonLayer({
      id: "adopted-1",
      geojson: makeCollection("user-edit"),
      metadata: { sourceKind: ADOPTED_VECTOR_SOURCE_KIND, geometryEdited: true },
    });
    useAppStore.getState().addLayer(edited);

    const removedFromControl: string[] = [];
    const control: VectorAdoptionControl = {
      getLayers: () => [
        {
          id: "adopted-1",
          name: "Adopted",
          sourceId: "src-1",
          format: "geojson",
          renderMode: "geojson",
          featureCount: 1,
          fields: ["label"],
          bbox: [10, 45, 10, 45],
          geometryType: "point",
          visible: true,
          opacity: 1,
          picker: false,
          ingestMode: "table",
          source: { kind: "url", url: "https://example.test/live.geojson" },
          style: {
            fillColor: "#3388ff",
            fillOpacity: 0.4,
            lineColor: "#3388ff",
            lineWidth: 2,
            circleColor: "#3388ff",
            circleRadius: 5,
            circleOpacity: 0.85,
          },
          layerIds: ["adopted-1-circle"],
        },
      ],
      getLayerGeoJSON: async () => makeCollection("remote-overwrite"),
      removeLayer: (id) => {
        removedFromControl.push(id);
      },
    };

    let guardInvocations = 0;
    const adopted = await adoptVectorControlLayers(control, {
      canAdopt: () => {
        guardInvocations += 1;
        return true;
      },
    });
    assert.deepEqual(adopted, []);
    assert.equal(guardInvocations, 1, "one-shot canAdopt guard is consumed even when edited");
    assert.deepEqual(removedFromControl, ["adopted-1"]);
    assert.equal(
      useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
      "user-edit",
      "edited adopted layer keeps local features",
    );

    // Also respects caller-provided canAdopt guard (e.g. outbox or visibility check).
    useAppStore.getState().updateLayer("adopted-1", {
      metadata: { sourceKind: ADOPTED_VECTOR_SOURCE_KIND },
    });
    removedFromControl.length = 0;
    const blockedByCallback = await adoptVectorControlLayers(control, {
      canAdopt: () => false,
    });
    assert.deepEqual(blockedByCallback, []);
    assert.deepEqual(removedFromControl, ["adopted-1"]);
    assert.equal(
      useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
      "user-edit",
    );
  });

  it("detects every pending-edit signal without false positives on other layers", () => {
    const layer = makeDynamicGeoJsonLayer({ id: "target" });
    assert.equal(layerHasPendingEdits(layer, {}), false);
    assert.equal(
      layerHasPendingEdits(layer, {
        geometryEditLayerId: "other",
        attributeTableDrafts: { other: { values: {} } },
        hasArcGisPendingEdits: false,
        outboxEntries: [{ layerId: "other" }],
      }),
      false,
    );
    assert.equal(
      layerHasPendingEdits({ ...layer, metadata: { ...layer.metadata, geometryEdited: true } }),
      true,
    );
    assert.equal(layerHasPendingEdits(layer, { geometryEditLayerId: "target" }), true);
    assert.equal(
      layerHasPendingEdits(layer, { attributeTableDrafts: { target: { values: {} } } }),
      true,
    );
    assert.equal(layerHasPendingEdits(layer, { hasArcGisPendingEdits: true }), true);
    assert.equal(layerHasPendingEdits(layer, { outboxEntries: [{ layerId: "target" }] }), true);
    assert.equal(
      isRefreshBlockedByPendingEdits({
        ...layer,
        mssqlWritebackPending: true,
        metadata: { ...layer.metadata, geometryEdited: true },
      }),
      false,
      "MSSQL writeback recovery layers remain refreshable even when geometryEdited is set",
    );
  });

  it("folds layer and ancestor group visibility for auto-refresh eligibility", () => {
    const parentGroup: LayerGroup = {
      id: "grp-parent",
      name: "Parent",
      visible: true,
      opacity: 1,
      collapsed: false,
    };
    const childGroup: LayerGroup = {
      id: "grp-child",
      name: "Child",
      parentId: "grp-parent",
      visible: true,
      opacity: 1,
      collapsed: false,
    };
    const layer = makeDynamicGeoJsonLayer({ visible: true, groupId: "grp-child" });

    assert.equal(isLayerEffectivelyVisible(layer, [parentGroup, childGroup]), true);
    assert.equal(
      isLayerEffectivelyVisible({ ...layer, visible: false }, [parentGroup, childGroup]),
      false,
    );
    assert.equal(
      isLayerEffectivelyVisible(layer, [{ ...parentGroup, visible: false }, childGroup]),
      false,
    );
    assert.equal(
      isLayerEffectivelyVisible(layer, [parentGroup, { ...childGroup, visible: false }]),
      false,
    );
  });

  it("reloads an existing raster tile source when sourceReloadRevision increments even with stacRendering", () => {
    useAppStore.getState().newProject({ name: "Tile reload test" });
    const setTilesCalls: string[][] = [];
    let repaints = 0;
    const sources = new Map<string, Record<string, unknown>>();
    const layers = new Map<string, Record<string, unknown>>();
    const fakeMap = {
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: Record<string, unknown>) => {
        sources.set(id, {
          ...spec,
          setTiles: (tiles: string[]) => {
            setTilesCalls.push(tiles);
            const entry = sources.get(id);
            if (entry) entry.tiles = tiles;
          },
        });
      },
      getLayer: (id: string) => layers.get(id),
      addLayer: (spec: Record<string, unknown>) => {
        layers.set(String(spec.id), spec);
      },
      setLayoutProperty: () => {},
      setPaintProperty: () => {},
      setLayerZoomRange: () => {},
      triggerRepaint: () => {
        repaints += 1;
      },
    } as unknown as Parameters<typeof syncRasterTileLayer>[0];

    const wms = makeWmsLayer({
      metadata: { service: "wms", stacRendering: "ndvi" },
    });
    syncRasterTileLayer(fakeMap, wms);
    assert.equal(setTilesCalls.length, 0);

    syncRasterTileLayer(fakeMap, {
      ...wms,
      metadata: { ...wms.metadata, sourceReloadRevision: 1 },
    });
    assert.equal(setTilesCalls.length, 1);
    assert.equal(repaints, 1);

    // Same revision does not reload a second time.
    syncRasterTileLayer(fakeMap, {
      ...wms,
      metadata: { ...wms.metadata, sourceReloadRevision: 1 },
    });
    assert.equal(setTilesCalls.length, 1);
  });

  it("rebuilds Cesium, Mapbox, and ArcGIS tile layers when metadata.sourceReloadRevision changes", () => {
    const baseWms = makeWmsLayer();
    const bumpedWms: GeoLibreLayer = {
      ...baseWms,
      metadata: { ...baseWms.metadata, sourceReloadRevision: 1 },
    };

    // Cesium
    assert.equal(needsRebuild(baseWms, { ...baseWms, metadata: { ...baseWms.metadata } }), false);
    assert.equal(needsRebuild(baseWms, bumpedWms), true);
    assert.equal(needsRebuild(bumpedWms, { ...bumpedWms }), false);

    // Mapbox
    const baseMapboxPlan = compileMapboxLayer(baseWms);
    const bumpedMapboxPlan = compileMapboxLayer(bumpedWms);
    assert.equal(mapboxSourceNeedsRebuild(baseWms, baseWms, baseMapboxPlan, baseMapboxPlan), false);
    assert.equal(
      mapboxSourceNeedsRebuild(baseWms, bumpedWms, baseMapboxPlan, bumpedMapboxPlan),
      true,
    );
    assert.equal(
      mapboxSourceNeedsRebuild(bumpedWms, bumpedWms, bumpedMapboxPlan, bumpedMapboxPlan),
      false,
    );

    // ArcGIS
    const baseArcgisPlan = compileArcgisLayer(baseWms);
    const bumpedArcgisPlan = compileArcgisLayer(bumpedWms);
    assert.ok(baseArcgisPlan && bumpedArcgisPlan);
    assert.equal(planSignature(baseArcgisPlan, baseWms), planSignature(baseArcgisPlan, baseWms));
    assert.notEqual(
      planSignature(baseArcgisPlan, baseWms),
      planSignature(bumpedArcgisPlan, bumpedWms),
    );
  });

  it("refreshes GeoRSS feeds and honors caller abort even when AbortSignal.any is unavailable", async () => {
    const origAny = AbortSignal.any;
    const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:georss="http://www.georss.org/georss">
        <channel>
          <title>Feed</title>
          <item>
            <title>Quake</title>
            <georss:point>45.0 10.0</georss:point>
          </item>
        </channel>
      </rss>`;
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Response(feedXml, { headers: { "content-type": "application/xml" } });
    }) as typeof fetch;
    try {
      (AbortSignal as unknown as { any?: unknown }).any = undefined;
      const geoRss = makeDynamicGeoJsonLayer({
        source: { type: "geojson", url: "https://example.test/feed.xml" },
        metadata: { sourceKind: "georss" },
      });
      const caller = new AbortController();
      const result = await refreshGeoJsonLayer(geoRss, {
        signal: caller.signal,
      });
      assert.equal(result.featureCount, 1);
      assert.ok(seenSignal);

      // An already-aborted caller signal must still propagate without AbortSignal.any.
      caller.abort(new DOMException("Cancelled", "AbortError"));
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal?.aborted) throw init.signal.reason;
        return new Response(feedXml);
      }) as typeof fetch;
      await assert.rejects(refreshGeoJsonLayer(geoRss, { signal: caller.signal }));
    } finally {
      (AbortSignal as unknown as { any: typeof AbortSignal.any }).any = origAny;
    }
  });
});

describe("useLayerRefresh dynamic interval lifecycle and safeguards", () => {
  interface TimerController {
    install(): void;
    restore(): void;
    activeCount(): number;
    tickAll(): void;
  }

  function createFakeIntervals(): TimerController {
    const origSetInterval = window.setInterval;
    const origClearInterval = window.clearInterval;
    let nextId = 1;
    const active = new Map<number, () => void>();
    return {
      install() {
        window.setInterval = ((cb: TimerHandler) => {
          const id = nextId++;
          if (typeof cb === "function") active.set(id, cb as () => void);
          return id;
        }) as unknown as typeof window.setInterval;
        window.clearInterval = ((id?: number) => {
          if (typeof id === "number") active.delete(id);
        }) as typeof window.clearInterval;
      },
      restore() {
        window.setInterval = origSetInterval;
        window.clearInterval = origClearInterval;
        active.clear();
      },
      activeCount() {
        return active.size;
      },
      tickAll() {
        for (const cb of [...active.values()]) cb();
      },
    };
  }

  function createHost(layerId: string) {
    let latestApi: ReturnType<typeof useLayerRefresh> | null = null;
    function Host() {
      const api = useLayerRefresh({ isCollapsed: true });
      latestApi = api;
      const status = api.refreshStatuses[layerId];
      return createElement(
        "output",
        { "data-testid": "refresh-status" },
        status ? `${status.type}:${status.message}` : "idle",
      );
    }
    return {
      Host,
      api: () => {
        if (!latestApi) throw new Error("Host not mounted");
        return latestApi;
      },
    };
  }

  it("stops the timer when hidden (directly or via group) or removed, and resumes when shown", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(makeCollection(`v${fetchCount}`)), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      useAppStore.getState().newProject({ name: "Visibility timer test" });
      const groupId = useAppStore.getState().addLayerGroup("Dynamic Group");
      const nowIso = new Date().toISOString();
      useAppStore.getState().addLayer(
        makeDynamicGeoJsonLayer({
          id: "live-1",
          groupId,
          visible: true,
          connection: {
            layerId: "live-1",
            interval: 15,
            lastSyncedAt: nowIso,
            lastError: null,
            onFailure: "keep-last",
          },
        }),
      );

      const { Host } = createHost("live-1");
      render(createElement(Host));
      assert.equal(intervals.activeCount(), 1, "visible layer registers an interval timer");
      assert.equal(fetchCount, 0, "freshly synced layer does not catch up immediately");

      await act(async () => {
        intervals.tickAll();
      });
      await waitFor(() => assert.equal(fetchCount, 1));
      assert.equal(useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label, "v1");

      // Hide the layer directly: timer must stop.
      act(() => useAppStore.getState().setLayerVisibility("live-1", false));
      assert.equal(intervals.activeCount(), 0, "hiding layer stops its interval timer");
      await act(async () => {
        intervals.tickAll();
      });
      assert.equal(fetchCount, 1, "no refresh runs while layer is hidden");

      // Show the layer again: timer restarts.
      act(() => useAppStore.getState().setLayerVisibility("live-1", true));
      assert.equal(intervals.activeCount(), 1, "showing layer restarts its interval timer");

      // Hide the parent group: timer must stop.
      act(() => useAppStore.getState().setLayerGroupVisibility(groupId, false));
      assert.equal(intervals.activeCount(), 0, "hiding ancestor group stops the timer");

      // Show the parent group, then remove the layer: timer must stop.
      act(() => useAppStore.getState().setLayerGroupVisibility(groupId, true));
      assert.equal(intervals.activeCount(), 1);
      act(() => useAppStore.getState().removeLayer("live-1"));
      assert.equal(intervals.activeCount(), 0, "removing layer clears its timer");

      // Re-add layer and switch project: timer must be cleared on project change.
      act(() => {
        useAppStore.getState().addLayer(
          makeDynamicGeoJsonLayer({
            id: "live-1",
            visible: true,
            connection: {
              layerId: "live-1",
              interval: 15,
              lastSyncedAt: nowIso,
              lastError: null,
              onFailure: "keep-last",
            },
          }),
        );
      });
      assert.equal(intervals.activeCount(), 1);
      act(() => useAppStore.getState().newProject({ name: "Next project" }));
      assert.equal(intervals.activeCount(), 0, "new project clears previous timers");
    } finally {
      intervals.restore();
    }
  });

  it("never starts overlapping requests when ticks fire while a refresh is in flight", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => pending.push(resolve))) as typeof fetch;

    try {
      useAppStore.getState().newProject({ name: "Overlap test" });
      useAppStore.getState().addLayer(
        makeDynamicGeoJsonLayer({
          id: "live-overlap",
          connection: {
            layerId: "live-overlap",
            interval: 5,
            lastSyncedAt: new Date().toISOString(),
            lastError: null,
            onFailure: "keep-last",
          },
        }),
      );

      const { Host, api } = createHost("live-overlap");
      render(createElement(Host));

      act(() => {
        intervals.tickAll();
        intervals.tickAll();
        intervals.tickAll();
      });
      await waitFor(() => assert.equal(pending.length, 1));

      // Even a manual refresh while the automatic request is in flight does not overlap.
      const layer = useAppStore.getState().layers[0]!;
      await act(async () => {
        await api().handleRefreshLayer(layer);
      });
      assert.equal(pending.length, 1, "in-flight request blocks overlapping refreshes");

      await act(async () => {
        pending[0](
          new Response(JSON.stringify(makeCollection("settled")), {
            headers: { "content-type": "application/json" },
          }),
        );
      });
      await waitFor(() => {
        assert.equal(
          useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
          "settled",
        );
      });

      // Once settled, the next tick starts a fresh request.
      act(() => intervals.tickAll());
      await waitFor(() => assert.equal(pending.length, 2));
    } finally {
      intervals.restore();
    }
  });

  it("never discards pending edits (both pre-flight and started mid-flight)", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => pending.push(resolve))) as typeof fetch;

    try {
      useAppStore.getState().newProject({ name: "Pending edits guard" });
      useAppStore.getState().addLayer(
        makeDynamicGeoJsonLayer({
          id: "live-edits",
          geojson: makeCollection("local-edit"),
          metadata: { sourceKind: "geojson-url", geometryEdited: true },
          connection: {
            layerId: "live-edits",
            interval: 10,
            lastSyncedAt: new Date().toISOString(),
            lastError: null,
            onFailure: "clear",
          },
        }),
      );

      const { Host, api } = createHost("live-edits");
      render(createElement(Host));

      // Pre-flight: automatic tick skips without calling fetch.
      act(() => intervals.tickAll());
      assert.equal(pending.length, 0, "auto-refresh skips layer with geometryEdited");

      // Pre-flight: manual refresh warns and preserves local edits.
      await act(async () => {
        await api().handleRefreshLayer(useAppStore.getState().layers[0]!);
      });
      assert.equal(pending.length, 0, "manual refresh does not fetch over pending edits");
      assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^warning:/);
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "local-edit",
      );

      // Clear geometryEdited so a request can start, then start an attribute draft mid-flight.
      act(() => {
        useAppStore.getState().updateLayer("live-edits", {
          metadata: { sourceKind: "geojson-url" },
        });
      });
      act(() => intervals.tickAll());
      await waitFor(() => assert.equal(pending.length, 1));

      act(() => {
        useAppStore
          .getState()
          .setAttributeTableDrafts("live-edits", { "feat-1": { label: "draft-value" } });
      });

      await act(async () => {
        pending[0](
          new Response(JSON.stringify(makeCollection("remote-overwrite")), {
            headers: { "content-type": "application/json" },
          }),
        );
      });

      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "local-edit",
        "mid-flight response must not discard pending attribute table drafts",
      );

      // Failure policy "clear" also preserves features when pending edits exist.
      const failurePatch = getRefreshFailureLayerPatch(
        useAppStore.getState().layers[0]!,
        "Network failed",
        false,
        true,
      );
      assert.equal(failurePatch.geojson, undefined);
    } finally {
      intervals.restore();
    }
  });

  /** Refreshed every 30 seconds and never synced, so opening the project refreshes at once. */
  const neverSynced = (onFailure: "keep-last" | "clear" = "keep-last") => ({
    layerId: "dyn-geojson",
    interval: 30,
    lastSyncedAt: null,
    lastError: null,
    onFailure,
  });

  it("records an automatic refresh that replaces features as an undo step", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    setHistoryCoalesceMs(0);
    let requests = 0;
    globalThis.fetch = (async () =>
      Response.json(makeCollection(`v${(requests += 1)}`))) as typeof fetch;
    const label = () => useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label;
    const steps = () => useAppStore.temporal.getState().pastStates.length;

    try {
      // Not due for a refresh, so its first features come from the project's own load.
      const linked = makeDynamicGeoJsonLayer({
        metadata: {},
        geojson: undefined,
        connection: { ...neverSynced(), lastSyncedAt: new Date().toISOString() },
      });
      useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked] });
      render(createElement(createHost(linked.id).Host));
      await act(() => restoreRemoteGeoJsonLayers());
      assert.equal(label(), "v1");
      assert.equal(steps(), 0);

      await act(async () => intervals.tickAll());
      await waitFor(() => assert.equal(label(), "v2"));
      assert.equal(steps(), 1);
      assert.equal(useAppStore.getState().isDirty, true);
      act(() => undo());
      assert.equal(label(), "v1");
    } finally {
      intervals.restore();
    }
  });

  it("leaves out the first features that an automatic refresh brings to an empty layer", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    setHistoryCoalesceMs(0);
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json(
        requests > 2 ? makeCollection("first") : { type: "FeatureCollection", features: [] },
      );
    }) as typeof fetch;

    try {
      const linked = makeDynamicGeoJsonLayer({
        metadata: {},
        geojson: undefined,
        connection: neverSynced(),
      });
      useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked] });
      render(createElement(createHost(linked.id).Host));
      for (const refresh of [1, 2, 3]) {
        if (refresh > 1) await act(async () => intervals.tickAll());
        await waitFor(() => {
          assert.equal(requests, refresh);
          assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^success/);
        });
        const { layers, isDirty } = useAppStore.getState();
        assert.equal(layers[0]?.geojson?.features.length, refresh > 2 ? 1 : 0);
        assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
        assert.equal(isDirty, false);
      }
    } finally {
      intervals.restore();
    }
  });

  // Neither refresh takes features away that the history could bring back.
  for (const [what, patch] of [
    [
      "a query layer without rows",
      {
        source: { type: "geojson" },
        metadata: sqlQueryLayerMetadata("SELECT * FROM quakes WHERE magnitude > 6"),
        geojson: { type: "FeatureCollection", features: [] },
      },
    ],
    [
      "a file that the vector control holds",
      {
        metadata: { sourceKind: VECTOR_SOURCE_KIND, externalNativeLayer: true },
        geojson: undefined,
      },
    ],
  ] satisfies [string, Partial<GeoLibreLayer>][]) {
    it(`leaves out automatic refreshes of ${what}`, async () => {
      setHistoryCoalesceMs(0);
      const layer = makeDynamicGeoJsonLayer({ ...patch, connection: neverSynced() });
      useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [layer] });
      const { Host, api } = createHost(layer.id);
      render(createElement(Host));
      await waitFor(() =>
        assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^success/),
      );
      assert.ok(useAppStore.getState().layers[0]?.connection?.lastSyncedAt);
      assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
      assert.equal(useAppStore.getState().isDirty, false);

      // Refresh in the layer's menu stays a step.
      await act(() => api().handleRefreshLayer(useAppStore.getState().layers[0]!));
      assert.equal(useAppStore.temporal.getState().pastStates.length, 1);
      assert.equal(useAppStore.getState().isDirty, true);
    });
  }

  // Without a MapLibre map, such as on the globe engine, the layer holds the complete download.
  for (const [byHand, viewportLoading] of [
    [false, true],
    [true, true],
    [false, false],
    [true, false],
  ]) {
    it(`${byHand ? "records" : "leaves out"} the first features of an ArcGIS layer that ${byHand ? "the user" : "the app"} loads ${viewportLoading ? "by viewport" : "as a whole"}`, async () => {
      const intervals = createFakeIntervals();
      intervals.install();
      // One step for writes that follow each other. The quiet ones after a refresh end it.
      setHistoryCoalesceMs(60_000);
      let found: FeatureCollection["features"] = [];
      let requests = 0;
      globalThis.fetch = (async (input) => {
        if (!String(input).includes("/query?")) {
          return Response.json({ advancedQueryCapabilities: { supportsPagination: true } });
        }
        requests += 1;
        return Response.json({ type: "FeatureCollection", features: found });
      }) as typeof fetch;
      const map = {
        getBounds: () => ({
          getWest: () => 9,
          getSouth: () => 44,
          getEast: () => 11,
          getNorth: () => 46,
        }),
        getZoom: () => 14,
        isMoving: () => false,
        on() {},
        off() {},
      };
      const shows = (count: number, steps: number) => {
        const { layers, isDirty } = useAppStore.getState();
        assert.equal(layers[0]?.geojson?.features.length, count);
        assert.equal(useAppStore.temporal.getState().pastStates.length, steps);
        assert.equal(isDirty, byHand && requests > opened);
      };
      let opened = Infinity;

      try {
        const layer = makeDynamicGeoJsonLayer({
          source: {
            type: "geojson",
            url: "https://example.test/FeatureServer/0/query?where=1%3D1",
            arcgisQueryUrl: "https://example.test/FeatureServer/0/query",
          },
          metadata: { sourceKind: "arcgis-feature-query", viewportLoading },
          geojson: undefined,
          connection: { ...neverSynced(), lastSyncedAt: new Date().toISOString() },
        });
        useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [layer] });
        const { Host, api } = createHost(layer.id);
        render(createElement(Host));
        // The loader writes the features in view itself. For a layer from the startup file, the
        // app asks it to.
        await act(async () => {
          restoreArcGISViewportLayers({ getMap: () => map } as unknown as GeoLibreAppAPI);
          await fetchStartupLayerData(new Set([layer.id]));
        });
        shows(0, 0);
        opened = requests;
        for (const count of [0, 1]) {
          if (count) found = makeCollection("first").features;
          const before = requests;
          await act(async () => {
            if (byHand) await api().handleRefreshLayer(useAppStore.getState().layers[0]!);
            else intervals.tickAll();
          });
          await waitFor(() => {
            assert.ok(requests > before);
            assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^success/);
          });
          shows(count, byHand ? count + 1 : 0);
        }
        act(() => undo());
        shows(byHand ? 0 : 1, byHand ? 1 : 0);
      } finally {
        intervals.restore();
      }
    });
  }

  // Both the project and the refresh load a linked file.
  for (const order of [
    ["project", "refresh"],
    ["refresh", "project"],
  ]) {
    it(`leaves out both loads of a linked file on opening if the ${order[0]} answers first`, async () => {
      const intervals = createFakeIntervals();
      intervals.install();
      setHistoryCoalesceMs(0);
      const answers: Record<string, (response: Response) => void> = {};
      const holdAnswerTo = (load: string) => {
        globalThis.fetch = (() =>
          new Promise<Response>((resolve) => (answers[load] = resolve))) as typeof fetch;
      };

      try {
        const linked = makeDynamicGeoJsonLayer({
          metadata: {},
          geojson: undefined,
          connection: neverSynced(),
        });
        useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked] });
        holdAnswerTo("refresh");
        render(createElement(createHost(linked.id).Host));
        await waitFor(() => assert.ok(answers.refresh));
        holdAnswerTo("project");
        const projectLoad = restoreRemoteGeoJsonLayers();
        await waitFor(() => assert.ok(answers.project));

        for (const load of order) {
          await act(async () => answers[load](Response.json(makeCollection(load))));
          if (load === "project") await act(() => projectLoad);
          else
            await waitFor(() =>
              assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^success/),
            );
        }
        const { layers, isDirty } = useAppStore.getState();
        assert.equal(layers[0]?.geojson?.features[0]?.properties?.label, "refresh");
        assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
        assert.equal(isDirty, false);
      } finally {
        intervals.restore();
      }
    });
  }

  // Two refreshes fail and the third works. The step is due when the old features go.
  for (const [onFailure, steps] of [
    ["keep-last", [0, 0, 1]],
    ["clear", [1, 1, 1]],
  ] as const) {
    it(`records one undo step for an outage with "${onFailure}"`, async () => {
      const intervals = createFakeIntervals();
      intervals.install();
      setHistoryCoalesceMs(0);
      let requests = 0;
      globalThis.fetch = (async () => {
        requests += 1;
        return requests > 2
          ? Response.json(makeCollection("back"))
          : new Response("", { status: 503 });
      }) as typeof fetch;

      try {
        // Saved with its features.
        const linked = makeDynamicGeoJsonLayer({ connection: neverSynced(onFailure) });
        useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked] });
        render(createElement(createHost(linked.id).Host));
        const label = () =>
          useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label;
        for (const refresh of [1, 2, 3]) {
          if (refresh > 1) await act(async () => intervals.tickAll());
          await waitFor(() => {
            assert.equal(requests, refresh);
            assert.match(
              screen.getByTestId("refresh-status").textContent ?? "",
              refresh > 2 ? /^success/ : /^error/,
            );
          });
          assert.equal(useAppStore.temporal.getState().pastStates.length, steps[refresh - 1]);
          assert.equal(useAppStore.getState().isDirty, steps[refresh - 1] > 0);
        }
        assert.equal(label(), "back");
        act(() => undo());
        assert.equal(label(), "initial");
      } finally {
        intervals.restore();
      }
    });
  }

  it('leaves out a "clear"-policy opening refresh failure after the project load answers first', async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    setHistoryCoalesceMs(0);
    const answers: Record<string, (response: Response) => void> = {};
    const holdAnswerTo = (load: string) => {
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => (answers[load] = resolve))) as typeof fetch;
    };

    try {
      const linked = makeDynamicGeoJsonLayer({
        metadata: {},
        geojson: undefined,
        connection: neverSynced("clear"),
      });
      useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked] });
      holdAnswerTo("refresh");
      render(createElement(createHost(linked.id).Host));
      await waitFor(() => assert.ok(answers.refresh));
      holdAnswerTo("project");
      const projectLoad = restoreRemoteGeoJsonLayers();
      await waitFor(() => assert.ok(answers.project));

      await act(async () => answers.project(Response.json(makeCollection("project"))));
      await act(() => projectLoad);
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "project",
      );

      await act(async () => answers.refresh(new Response("", { status: 503 })));
      await waitFor(() =>
        assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^error:/),
      );
      assert.deepEqual(useAppStore.getState().layers[0]?.geojson?.features, []);
      assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
      assert.equal(useAppStore.getState().isDirty, false);
    } finally {
      intervals.restore();
    }
  });

  it("keeps the opening refresh's features on undo when an unrelated edit happened after project restore", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    setHistoryCoalesceMs(0);
    const answers: Record<string, (response: Response) => void> = {};
    const holdAnswerTo = (load: string) => {
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => (answers[load] = resolve))) as typeof fetch;
    };

    try {
      const linked = makeDynamicGeoJsonLayer({
        metadata: {},
        geojson: undefined,
        connection: neverSynced(),
      });
      const other = geojsonLayer({ id: "other" });
      useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [linked, other] });
      holdAnswerTo("refresh");
      render(createElement(createHost(linked.id).Host));
      await waitFor(() => assert.ok(answers.refresh));
      holdAnswerTo("project");
      const projectLoad = restoreRemoteGeoJsonLayers();
      await waitFor(() => assert.ok(answers.project));

      await act(async () => answers.project(Response.json(makeCollection("project"))));
      await act(() => projectLoad);
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "project",
      );

      // An unrelated edit snapshots the project-loaded copy; a later feature edit undone into
      // futureStates must stay untouched when the opening refresh replaces the fetched copy.
      act(() => useAppStore.getState().setLayerVisibility("other", false));
      act(() =>
        useAppStore.getState().updateLayer(linked.id, { geojson: makeCollection("edited") }),
      );
      act(() => undo());
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "project",
      );

      await act(async () => answers.refresh(Response.json(makeCollection("refresh"))));
      await waitFor(() =>
        assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^success/),
      );
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "refresh",
      );
      assert.equal(useAppStore.temporal.getState().pastStates.length, 1);

      act(() => undo());
      assert.equal(useAppStore.getState().layers[1]?.visible, true);
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "refresh",
      );

      // Redoing back through the unrelated edit and the feature edit still preserves the user's edit.
      act(() => redo());
      act(() => redo());
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "edited",
      );
    } finally {
      intervals.restore();
    }
  });

  it("leaves a watched file's first features out of the undo history", async () => {
    setHistoryCoalesceMs(0);
    const file = new TextEncoder().encode(JSON.stringify(makeCollection("v1")));
    let fileChanged: ((event: { index: number; message: null }) => void) | undefined;
    const desktop = window as Window & { __TAURI_INTERNALS__?: unknown };
    desktop.__TAURI_INTERNALS__ = {
      invoke: async (command: string) =>
        command === "plugin:fs|stat" ? { size: file.length } : file,
      transformCallback: (callback: typeof fileChanged) => {
        fileChanged = callback;
        return 1;
      },
    };
    const currentLayer = () => useAppStore.getState().layers[0]!;
    const steps = () => useAppStore.temporal.getState().pastStates.length;
    const saved = geojsonLayer({
      sourcePath: "/data/roads.geojson",
      metadata: { watch: true },
      geojson: undefined,
    });
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [saved] });
    const { Host, api } = createHost(saved.id);
    const { unmount } = render(createElement(Host));

    try {
      await waitFor(() => assert.ok(fileChanged));
      act(() => fileChanged!({ index: 0, message: null }));
      await waitFor(() =>
        assert.equal(currentLayer().geojson?.features[0]?.properties?.label, "v1"),
      );
      assert.equal(steps(), 0);
      assert.equal(useAppStore.getState().isDirty, false);

      // What "Reload from disk" calls.
      await act(() => api().handleRefreshLayer(currentLayer()));
      assert.equal(steps(), 1);
      assert.equal(useAppStore.getState().isDirty, true);
    } finally {
      unmount(); // Ends the watch, which still needs the stand-in.
      delete desktop.__TAURI_INTERNALS__;
    }
  });

  it("records a watched file reload as an undo step after restoreLocalFileLayers has loaded it", async () => {
    setHistoryCoalesceMs(0);
    let file = new TextEncoder().encode(JSON.stringify(makeCollection("v1")));
    let fileChanged: ((event: { index: number; message: null }) => void) | undefined;
    const desktop = window as Window & { __TAURI_INTERNALS__?: unknown };
    desktop.__TAURI_INTERNALS__ = {
      invoke: async (command: string) =>
        command === "plugin:fs|stat" ? { size: file.length } : file,
      transformCallback: (callback: typeof fileChanged) => {
        fileChanged = callback;
        return 1;
      },
    };
    const currentLayer = () => useAppStore.getState().layers[0]!;
    const steps = () => useAppStore.temporal.getState().pastStates.length;
    const saved = geojsonLayer({
      sourcePath: "/data/roads.geojson",
      metadata: { watch: true, localFileReloadable: true },
      geojson: undefined,
    });
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [saved] });
    const { Host } = createHost(saved.id);
    const { unmount } = render(createElement(Host));

    try {
      await waitFor(() => assert.ok(fileChanged));
      await act(() => restoreLocalFileLayers());
      assert.equal(currentLayer().geojson?.features[0]?.properties?.label, "v1");
      assert.equal(steps(), 0);
      assert.equal(useAppStore.getState().isDirty, false);

      file = new TextEncoder().encode(JSON.stringify(makeCollection("v2")));
      act(() => fileChanged!({ index: 0, message: null }));
      await waitFor(() =>
        assert.equal(currentLayer().geojson?.features[0]?.properties?.label, "v2"),
      );
      assert.equal(steps(), 1);
      assert.equal(useAppStore.getState().isDirty, true);

      act(() => undo());
      assert.equal(currentLayer().geojson?.features[0]?.properties?.label, "v1");
    } finally {
      unmount();
      delete desktop.__TAURI_INTERNALS__;
    }
  });

  it("schedules WMS tile reloads monotonically across undo without claiming verified sync success or dirtying the project", async () => {
    const intervals = createFakeIntervals();
    intervals.install();
    const origNow = Date.now;
    let fakeNow = origNow();
    Date.now = () => fakeNow;
    try {
      useAppStore.getState().newProject({ name: "WMS refresh" });
      useAppStore.getState().addLayer(
        makeWmsLayer({
          id: "live-wms",
          connection: {
            layerId: "live-wms",
            interval: 30,
            lastSyncedAt: null,
            lastError: null,
            onFailure: "keep-last",
          },
          metadata: {
            service: "wms",
          },
        }),
      );
      useAppStore.setState({ isDirty: false });

      const { Host, api } = createHost("live-wms");
      render(createElement(Host));
      assert.equal(intervals.activeCount(), 1);
      assert.equal(useAppStore.getState().isDirty, false);

      // Returning to the tab before one interval elapses must not trigger an immediate reload.
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      assert.equal(useAppStore.getState().layers[0]?.metadata.sourceReloadRevision, undefined);

      fakeNow += 30_000;
      await act(async () => {
        intervals.tickAll();
      });
      await waitFor(() => {
        assert.equal(useAppStore.getState().layers[0]?.metadata.sourceReloadRevision, 1);
      });
      // Does not claim verified HTTP sync success, persist lastReloadRequestedAt, or mark clean projects dirty.
      assert.equal(useAppStore.getState().layers[0]?.connection?.lastSyncedAt, null);
      assert.equal(useAppStore.getState().layers[0]?.metadata.lastReloadRequestedAt, undefined);
      assert.equal(typeof api().tileReloadRequestedAt["live-wms"], "string");
      assert.equal(useAppStore.getState().isDirty, false);
      assert.match(
        screen.getByTestId("refresh-status").textContent ?? "",
        /^info:Reload requested/,
      );

      // Immediate tick before another interval elapses is skipped (no double reload after catch-up).
      await act(async () => {
        intervals.tickAll();
      });
      assert.equal(useAppStore.getState().layers[0]?.metadata.sourceReloadRevision, 1);

      // Second tick after one interval advances to revision 2.
      fakeNow += 30_000;
      await act(async () => {
        intervals.tickAll();
      });
      await waitFor(() => {
        assert.equal(useAppStore.getState().layers[0]?.metadata.sourceReloadRevision, 2);
      });

      // Simulate undo snapping metadata.sourceReloadRevision back to 1.
      act(() => {
        const current = useAppStore.getState().layers[0]!;
        useAppStore.getState().updateLayer("live-wms", {
          metadata: { ...current.metadata, sourceReloadRevision: 1 },
        });
      });

      // Next tick after one interval must issue revision 3 (ahead of ledger 2), not re-issue 2.
      fakeNow += 30_000;
      await act(async () => {
        intervals.tickAll();
      });
      await waitFor(() => {
        assert.equal(useAppStore.getState().layers[0]?.metadata.sourceReloadRevision, 3);
      });
    } finally {
      Date.now = origNow;
      intervals.restore();
    }
  });

  it("does not let an aborted old-project request clear a new project's refreshing status", async () => {
    const rejections: Array<(error: unknown) => void> = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        rejections.push(reject);
        init?.signal?.addEventListener("abort", () => {
          // Reject asynchronously so project B can start its own refresh first.
        });
      })) as typeof fetch;

    useAppStore.getState().newProject({ name: "Project A" });
    useAppStore.getState().addLayer(makeDynamicGeoJsonLayer({ id: "shared-id" }));

    const { Host, api } = createHost("shared-id");
    render(createElement(Host));

    // Start refresh in Project A.
    void api().handleRefreshLayer(useAppStore.getState().layers[0]!);
    await waitFor(() => assert.equal(rejections.length, 1));
    assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^refreshing:/);

    // Switch to Project B reusing the same layer ID, and start a fresh refresh before A's rejection lands.
    act(() => {
      useAppStore.getState().newProject({ name: "Project B" });
      useAppStore.getState().addLayer(makeDynamicGeoJsonLayer({ id: "shared-id" }));
    });
    void api().handleRefreshLayer(useAppStore.getState().layers[0]!);
    await waitFor(() => assert.equal(rejections.length, 2));
    assert.match(screen.getByTestId("refresh-status").textContent ?? "", /^refreshing:/);

    // Now Project A's aborted request rejects: it must NOT clear Project B's refreshing status.
    await act(async () => {
      rejections[0](new DOMException("Aborted", "AbortError"));
    });
    assert.match(
      screen.getByTestId("refresh-status").textContent ?? "",
      /^refreshing:/,
      "old project's aborted request must not wipe the new project's status",
    );
  });
});

describe("RefreshSettingsDialog", () => {
  function DialogHarness({
    layer,
    lastReloadRequestedAt,
    isLayerHidden = false,
    hasPendingEdits = false,
    onSetInterval = () => {},
    onRefreshNow = () => {},
  }: {
    layer: GeoLibreLayer;
    lastReloadRequestedAt?: string;
    isLayerHidden?: boolean;
    hasPendingEdits?: boolean;
    onSetInterval?: (target: GeoLibreLayer, intervalMs: number) => void;
    onRefreshNow?: (target: GeoLibreLayer) => void;
  }) {
    const settings = useRefreshSettingsDialog([layer]);
    if (settings.refreshSettingsLayerId !== layer.id) {
      settings.setRefreshSettingsLayerId(layer.id);
    }
    return createElement(RefreshSettingsDialog, {
      settings,
      setRefreshInterval: onSetInterval,
      setRefreshFailurePolicy: () => {},
      lastReloadRequestedAt,
      isLayerHidden,
      hasPendingEdits,
      onRefreshNow,
    });
  }

  it("validates custom interval range and shows the last refresh result and pause states", async () => {
    const applied: number[] = [];
    let refreshedNow = 0;
    const layer = makeDynamicGeoJsonLayer({
      connection: {
        layerId: "dyn-geojson",
        interval: 30,
        lastSyncedAt: "2026-08-01T12:00:00.000Z",
        lastError: "502 Bad Gateway",
        onFailure: "keep-last",
      },
    });

    render(
      createElement(DialogHarness, {
        layer,
        isLayerHidden: true,
        hasPendingEdits: true,
        onSetInterval: (_target, intervalMs) => applied.push(intervalMs),
        onRefreshNow: () => {
          refreshedNow += 1;
        },
      }),
    );

    const statusBox = await waitFor(() => screen.getByTestId("layer-refresh-last-result"));
    assert.match(statusBox.textContent ?? "", /502 Bad Gateway/);
    assert.match(statusBox.textContent ?? "", /paused while this layer is hidden/i);
    assert.match(statusBox.textContent ?? "", /pending edits/i);

    const refreshNowButton = screen.getByRole("button", { name: "Refresh now" });
    assert.equal((refreshNowButton as HTMLButtonElement).disabled, true);
    fireEvent.click(refreshNowButton);
    assert.equal(refreshedNow, 0);

    // Switch to custom interval and verify out-of-range input is rejected.
    const select = screen.getByLabelText("Interval");
    fireEvent.change(select, { target: { value: "custom" } });

    const input = screen.getByLabelText("Custom interval (seconds)");
    const applyButton = screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "999999" } });
    assert.equal(applyButton.disabled, true);
    assert.match(screen.getByRole("alert").textContent ?? "", /86,400/);

    fireEvent.change(input, { target: { value: "0" } });
    assert.equal(applyButton.disabled, true);

    fireEvent.change(input, { target: { value: "45" } });
    assert.equal(applyButton.disabled, false);
    fireEvent.click(applyButton);
    assert.deepEqual(applied, [45_000]);
  });

  it("shows never-refreshed and succeeded states and enables Refresh now when clean", async () => {
    let refreshedNow = 0;
    const neverRefreshed = makeDynamicGeoJsonLayer({ id: "clean-1" });
    const { rerender } = render(
      createElement(DialogHarness, {
        layer: neverRefreshed,
        onRefreshNow: () => {
          refreshedNow += 1;
        },
      }),
    );

    const statusBox = await waitFor(() => screen.getByTestId("layer-refresh-last-result"));
    assert.match(statusBox.textContent ?? "", /Not refreshed yet/);

    const refreshNowButton = screen.getByRole("button", { name: "Refresh now" });
    assert.equal((refreshNowButton as HTMLButtonElement).disabled, false);
    fireEvent.click(refreshNowButton);
    assert.equal(refreshedNow, 1);

    const succeeded = makeDynamicGeoJsonLayer({
      id: "clean-1",
      connection: {
        layerId: "clean-1",
        interval: 60,
        lastSyncedAt: "2026-08-01T12:00:00.000Z",
        lastError: null,
        onFailure: "keep-last",
      },
    });
    rerender(createElement(DialogHarness, { layer: succeeded }));
    assert.match(screen.getByTestId("layer-refresh-last-result").textContent ?? "", /Succeeded/);

    const tileRequested = makeWmsLayer({
      id: "clean-1",
      connection: {
        layerId: "clean-1",
        interval: 60,
        lastSyncedAt: "2026-08-01T10:00:00.000Z",
        lastError: "Previous error",
        onFailure: "keep-last",
      },
      metadata: {
        service: "wms",
      },
    });
    rerender(
      createElement(DialogHarness, {
        layer: tileRequested,
        lastReloadRequestedAt: "2026-08-01T12:00:00.000Z",
      }),
    );
    const tileStatusText = screen.getByTestId("layer-refresh-last-result").textContent ?? "";
    assert.match(tileStatusText, /Previous error/);
    assert.match(tileStatusText, /Reload requested/);
  });
});
