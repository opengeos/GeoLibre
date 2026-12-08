import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  isValidSavedViewName,
  layerSavedViewRef,
  normalizeLayerCapabilities,
  normalizeSavedViewMetadata,
  parseProject,
  resolveLayerCapabilities,
  serializeProject,
  supportsServerSavedViews,
  type GeoLibreLayer,
} from "@geolibre/core";
import { listPostgisViews, type PostgisSavedViewSummary } from "@geolibre/processing";
import {
  mapServerSavedViewMetadata,
  mergeSavedViewCapabilities,
} from "../apps/geolibre-desktop/src/lib/saved-view-metadata";
import {
  createPostgisSyncAdapter,
  postgisOutboxId,
  postgisOutboxTarget,
} from "../apps/geolibre-desktop/src/lib/edit-sync/postgis-edit-sync";
import type { OutboxEntry } from "../apps/geolibre-desktop/src/lib/edit-sync/edit-outbox";

function makeLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "layer-1",
    name: "Test Layer",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...overrides,
  };
}

function makePostgisLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return makeLayer({
    source: { type: "geojson", service: "postgis", schema: "public", table: "parcels" },
    metadata: {
      sourceKind: "postgis-table",
      postgisSchema: "public",
      postgisTable: "parcels",
      postgisPrimaryKey: "id",
      postgisGeometryColumn: "geom",
      postgisConnectionLabel: "postgres://user@db.example/gis",
    },
    ...overrides,
  });
}

function makeServerSummary(
  overrides: Partial<PostgisSavedViewSummary> = {},
): PostgisSavedViewSummary {
  return {
    name: "knox-public",
    label: "Knox Public Parcels",
    description: "Public parcel records in Knox County.",
    schema_name: "public",
    table: "parcels",
    geometry_column: "geom",
    filter_summary: "county = 'Knox' AND intersects bbox [-84.2, 35.8, -83.7, 36.1]",
    has_attribute_filter: true,
    has_spatial_filter: true,
    own_features_only: false,
    own_features_exempt: false,
    creator_column: null,
    fields: ["id", "county"],
    capabilities: { create: false, update: false, delete: false },
    enforced_server_side: true,
    ...overrides,
  };
}

describe("saved view definitions (@geolibre/core)", () => {
  it("validates saved view names strictly", () => {
    assert.equal(isValidSavedViewName("knox-public"), true);
    assert.equal(isValidSavedViewName("v1.reports_mine"), true);
    assert.equal(isValidSavedViewName("  valid-name  "), true);
    assert.equal(isValidSavedViewName(""), false);
    assert.equal(isValidSavedViewName("../escape"), false);
    assert.equal(isValidSavedViewName("has space"), false);
    assert.equal(isValidSavedViewName("a".repeat(65)), false);
    assert.equal(isValidSavedViewName(42), false);
  });

  it("only allows saved views on server-backed per-request layer types", () => {
    assert.equal(supportsServerSavedViews(makePostgisLayer()), true);
    assert.equal(
      supportsServerSavedViews(
        makeLayer({
          source: { type: "geojson", service: "postgis" },
          metadata: {},
        }),
      ),
      true,
    );

    // Client-resident, direct range-read, and Martin tile layers must return false
    assert.equal(supportsServerSavedViews(makeLayer()), false);
    assert.equal(
      supportsServerSavedViews(makeLayer({ metadata: { sourceKind: "duckdb-query" } })),
      false,
    );
    assert.equal(supportsServerSavedViews(makeLayer({ type: "cog" })), false);
    assert.equal(supportsServerSavedViews(makeLayer({ type: "pmtiles" })), false);
    assert.equal(supportsServerSavedViews(makeLayer({ type: "mbtiles" })), false);
    assert.equal(
      supportsServerSavedViews(
        makeLayer({
          type: "vector-tiles",
          metadata: { sourceKind: "martin-postgis" },
        }),
      ),
      false,
    );
    assert.equal(supportsServerSavedViews(undefined), false);
  });

  it("resolves layerSavedViewRef only on supported server-backed layers", () => {
    const pg = makePostgisLayer({ capabilities: { view: "knox-public" } });
    assert.equal(layerSavedViewRef(pg), "knox-public");

    const fromSavedView = makePostgisLayer({
      savedView: {
        name: "reports-mine",
        filterSummary: "own features only",
        enforcedServerSide: true,
      },
    });
    assert.equal(layerSavedViewRef(fromSavedView), "reports-mine");

    const fromMeta = makePostgisLayer({
      metadata: {
        sourceKind: "postgis-table",
        postgisViewName: "meta-view",
      },
    });
    assert.equal(layerSavedViewRef(fromMeta), "meta-view");

    // Local GeoJSON with hand-edited capabilities.view must never claim a saved view
    const local = makeLayer({ capabilities: { view: "knox-public" } });
    assert.equal(layerSavedViewRef(local), undefined);
  });

  it("normalizes capabilities.view and enforces server view capability restrictions", () => {
    assert.deepEqual(normalizeLayerCapabilities({ query: true, view: "knox-public" }), {
      query: true,
      view: "knox-public",
    });
    assert.deepEqual(normalizeLayerCapabilities({ view: "../bad" }), undefined);

    const pg = makePostgisLayer({
      capabilities: { create: true, update: true, delete: true, view: "knox-public" },
      savedView: {
        name: "knox-public",
        filterSummary: "county = 'Knox'",
        capabilities: { create: false, delete: false },
        enforcedServerSide: true,
      },
    });
    // Server view false restrictions always narrow resolved capabilities
    assert.deepEqual(resolveLayerCapabilities(pg), {
      query: true,
      create: false,
      update: true,
      delete: false,
      export: true,
    });
  });

  it("normalizes savedView metadata and strips it from non-server layers in parseProject", () => {
    const normalized = normalizeSavedViewMetadata({
      name: "reports-mine",
      label: "My Reports",
      description: "Inspector rows only",
      filterSummary: "own features only (created_by = current user)",
      hasAttributeFilter: true,
      hasSpatialFilter: false,
      ownFeaturesOnly: true,
      ownFeaturesExempt: false,
      creatorColumn: "created_by",
      fields: ["id", "title", "id", ""],
      capabilities: { delete: false, ignored: true },
    });
    assert.deepEqual(normalized, {
      name: "reports-mine",
      label: "My Reports",
      description: "Inspector rows only",
      filterSummary: "own features only (created_by = current user)",
      hasAttributeFilter: true,
      hasSpatialFilter: false,
      ownFeaturesOnly: true,
      ownFeaturesExempt: false,
      creatorColumn: "created_by",
      fields: ["id", "title"],
      capabilities: { delete: false },
      enforcedServerSide: true,
    });

    assert.equal(normalizeSavedViewMetadata({ name: "../bad", filterSummary: "x" }), undefined);
    assert.equal(normalizeSavedViewMetadata({ name: "valid", filterSummary: "   " }), undefined);

    const rawProject = createEmptyProject("Saved View Test");
    rawProject.layers = [
      makePostgisLayer({
        id: "pg-1",
        capabilities: { view: "knox-public" },
        savedView: {
          name: "knox-public",
          filterSummary: "county = 'Knox'",
          enforcedServerSide: true,
        },
      }),
      makeLayer({
        id: "local-1",
        savedView: {
          name: "bogus",
          filterSummary: "should be stripped",
          enforcedServerSide: true,
        },
      }),
    ];
    const project = parseProject(serializeProject(rawProject));

    const pgOut = project.layers.find((l) => l.id === "pg-1");
    const localOut = project.layers.find((l) => l.id === "local-1");
    assert.equal(pgOut?.capabilities?.view, "knox-public");
    assert.equal(pgOut?.savedView?.name, "knox-public");
    assert.equal(localOut?.savedView, undefined);
  });
});

describe("saved view metadata mapping and PostGIS edit sync", () => {
  it("maps server view summary and keeps server capability restrictions separate from user declarations", () => {
    const summary = makeServerSummary();
    const mapped = mapServerSavedViewMetadata(summary);
    assert.equal(mapped?.name, "knox-public");
    assert.equal(mapped?.label, "Knox Public Parcels");
    assert.equal(mapped?.enforcedServerSide, true);
    assert.deepEqual(mapped?.fields, ["id", "county"]);

    // Server capability restrictions stay on savedView.capabilities rather than
    // being copied into layer.capabilities, so refreshed server permissions can
    // relax later while independent user declarations stay intact.
    const merged = mergeSavedViewCapabilities({ create: true, export: false }, summary);
    assert.deepEqual(merged, {
      view: "knox-public",
      create: true,
      export: false,
    });

    const restrictedLayer = makePostgisLayer({
      capabilities: merged,
      savedView: mapped,
    });
    assert.deepEqual(resolveLayerCapabilities(restrictedLayer), {
      query: true,
      create: false,
      update: false,
      delete: false,
      export: false,
    });

    const relaxedLayer = makePostgisLayer({
      capabilities: merged,
      savedView: mapServerSavedViewMetadata(
        makeServerSummary({ capabilities: { create: true, update: true, delete: false } }),
      ),
    });
    assert.deepEqual(resolveLayerCapabilities(relaxedLayer), {
      query: true,
      create: true,
      update: true,
      delete: false,
      export: false,
    });
  });

  it("carries view_name through PostGIS edit outbox target, id, read, and write", async () => {
    const layer = makePostgisLayer({
      capabilities: { view: "reports-mine" },
    });
    const target = postgisOutboxTarget(layer);
    assert.ok(target);
    assert.equal(target.viewName, "reports-mine");
    assert.ok(postgisOutboxId(target, layer.id).includes("reports-mine"));

    const readCalls: Array<Record<string, unknown>> = [];
    const writeCalls: Array<Record<string, unknown>> = [];
    const entry: OutboxEntry = {
      id: postgisOutboxId(target, layer.id),
      backend: "postgis",
      target,
      targetLabel: "public.parcels",
      layerId: layer.id,
      layerName: layer.name,
      ops: [],
      status: "pending",
      conflicts: [],
      attempts: 0,
      createdAt: 0,
      updatedAt: 0,
    };

    const adapter = createPostgisSyncAdapter(entry, {
      resolveConnection: () => "postgresql://user@db.example/gis",
      read: async (req) => {
        readCalls.push(req as unknown as Record<string, unknown>);
        return {
          geojson: { type: "FeatureCollection", features: [] },
          schema: "public",
          table: "parcels",
          geometry_column: "geom",
          srid: 4326,
          primary_key: "id",
          feature_count: 0,
          row_hashes: {},
        };
      },
      write: async (req) => {
        writeCalls.push(req as unknown as Record<string, unknown>);
        return {
          schema: "public",
          table: "parcels",
          feature_count: 1,
          inserted: 1,
          updated: 0,
          deleted: 0,
          messages: [],
          skipped_fields: [],
        };
      },
    });

    const remote = await adapter.fetchRemote(entry, [], []);
    assert.equal(readCalls[0]?.view_name, "reports-mine");

    await adapter.apply(entry, {
      inserts: [
        {
          id: "op-1",
          kind: "insert",
          key: null,
          feature: {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-83.9, 35.95] },
            properties: { title: "New" },
          },
          mineFingerprint: "fp-1",
        },
      ],
      updates: [],
      deletes: [],
      remote,
    });
    assert.equal(writeCalls[0]?.view_name, "reports-mine");
  });

  it("queries GET /postgis/views with schema_name and table filters", async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          views: [makeServerSummary()],
          require_view: false,
          require_view_for_tables: ["public.parcels"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const result = await listPostgisViews(
        { schema_name: "public", table: "parcels" },
        "http://127.0.0.1:8765",
      );
      assert.equal(
        requestedUrls[0],
        "http://127.0.0.1:8765/postgis/views?schema_name=public&table=parcels",
      );
      assert.equal(result.views.length, 1);
      assert.deepEqual(result.require_view_for_tables, ["public.parcels"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
