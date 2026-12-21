import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  parseProject,
  serializeProject,
  type GeoLibreLayer,
} from "@geolibre/core";
import { resolveCurvature, type TerrainDem } from "@geolibre/processing";
import { viewshedLayerMetadata } from "../apps/geolibre-desktop/src/lib/run-viewshed";
import {
  formatViewshedResolutionMeters,
  viewshedTerrainMetadata,
} from "../apps/geolibre-desktop/src/components/panels/layer-panel/layer-panel-utils";

function makeLayer(metadata: Record<string, unknown>): GeoLibreLayer {
  return {
    id: "viewshed-1",
    name: "Viewshed",
    type: "image",
    source: { type: "image" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata,
  };
}

function terrainDem(): TerrainDem {
  return {
    width: 401,
    height: 501,
    values: new Float32Array(401 * 501),
    bbox: [-0.01, -0.01, 0.01, 0.01],
    elevationSource: {
      identifier: "terrarium",
      urlTemplate: "https://terrain.example/{z}/{x}/{y}.png",
    },
    terrainZoom: 14,
    terrainTiles: { loaded: 3, requested: 4 },
    samplingResolutionMeters: { x: 10, y: 8 },
  };
}

describe("viewshed terrain metadata", () => {
  it("writes terrain provenance and preserves it across project save and reopen", () => {
    const metadata = {
      sourceKind: "viewshed",
      ...viewshedLayerMetadata({
        lng: -122.4,
        lat: 37.8,
        radiusMeters: 2_000,
        observerHeightMeters: 1.8,
        observerGroundMeters: 42,
        curvature: resolveCurvature({}),
        dem: terrainDem(),
      }),
    };
    const layer = makeLayer(metadata);
    assert.deepEqual(viewshedTerrainMetadata(layer), {
      elevationSourceIdentifier: "terrarium",
      elevationSourceUrlTemplate: "https://terrain.example/{z}/{x}/{y}.png",
      terrainZoom: 14,
      terrainTiles: { loaded: 3, requested: 4 },
      samplingResolutionMeters: { x: 10, y: 8 },
    });

    const project = createEmptyProject("Viewshed project");
    project.layers.push(layer);
    const reopened = parseProject(serializeProject(project));
    assert.deepEqual(reopened.layers[0].metadata, metadata);
  });

  it("redacts credentials from the stored terrain URL template", () => {
    const dem = terrainDem();
    dem.elevationSource!.urlTemplate =
      "https://terrain.example/{z}/{x}/{y}.png?token=secret&style=terrain";

    const metadata = viewshedLayerMetadata({
      lng: -122.4,
      lat: 37.8,
      radiusMeters: 2_000,
      observerHeightMeters: 1.8,
      observerGroundMeters: 42,
      curvature: resolveCurvature({}),
      dem,
    });

    assert.deepEqual(metadata.viewshed.elevationSource, {
      identifier: "terrarium",
      urlTemplate: "https://terrain.example/{z}/{x}/{y}.png?style=terrain",
    });
  });

  it("reports every terrain value as missing for an older saved viewshed", () => {
    assert.deepEqual(
      viewshedTerrainMetadata(
        makeLayer({
          sourceKind: "viewshed",
          viewshed: { radiusMeters: 2_000, observerHeightMeters: 1.8 },
        }),
      ),
      {
        elevationSourceIdentifier: null,
        elevationSourceUrlTemplate: null,
        terrainZoom: null,
        terrainTiles: null,
        samplingResolutionMeters: null,
      },
    );

    const dem = terrainDem();
    delete dem.elevationSource;
    delete dem.terrainZoom;
    delete dem.terrainTiles;
    delete dem.samplingResolutionMeters;
    const metadata = viewshedLayerMetadata({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      observerHeightMeters: 1.8,
      observerGroundMeters: 0,
      curvature: resolveCurvature({}),
      dem,
    });
    assert.equal("elevationSource" in metadata.viewshed, false);
    assert.equal("terrainZoom" in metadata.viewshed, false);
    assert.equal("terrainTiles" in metadata.viewshed, false);
    assert.equal("samplingResolutionMeters" in metadata.viewshed, false);
  });

  it("does not display invalid numeric provenance as recorded", () => {
    assert.deepEqual(
      viewshedTerrainMetadata(
        makeLayer({
          sourceKind: "viewshed",
          viewshed: {
            elevationSource: { identifier: "", urlTemplate: [] },
            terrainZoom: 12.5,
            terrainTiles: { loaded: Number.NaN, requested: Number.POSITIVE_INFINITY },
            samplingResolutionMeters: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
          },
        }),
      ),
      {
        elevationSourceIdentifier: null,
        elevationSourceUrlTemplate: null,
        terrainZoom: null,
        terrainTiles: null,
        samplingResolutionMeters: null,
      },
    );
    assert.equal(
      viewshedTerrainMetadata(
        makeLayer({
          sourceKind: "viewshed",
          viewshed: {
            terrainZoom: -1,
            samplingResolutionMeters: { x: 0, y: -1 },
          },
        }),
      )?.samplingResolutionMeters,
      null,
    );
  });

  for (const [label, terrainTiles] of [
    ["negative loaded", { loaded: -1, requested: 4 }],
    ["negative requested", { loaded: 0, requested: -1 }],
    ["non-integer loaded", { loaded: 1.5, requested: 4 }],
    ["non-integer requested", { loaded: 1, requested: 4.5 }],
    ["NaN", { loaded: Number.NaN, requested: 4 }],
    ["infinite requested", { loaded: 1, requested: Number.POSITIVE_INFINITY }],
    ["unsafe integer", { loaded: 1, requested: Number.MAX_SAFE_INTEGER + 1 }],
    ["strings", { loaded: "3", requested: "4" }],
    ["loaded above requested", { loaded: 5, requested: 4 }],
    ["zero requested", { loaded: 0, requested: 0 }],
  ] as const) {
    it(`does not display ${label} tile coverage as recorded`, () => {
      assert.equal(
        viewshedTerrainMetadata(makeLayer({ sourceKind: "viewshed", viewshed: { terrainTiles } }))
          ?.terrainTiles,
        null,
      );
    });
  }

  it("redacts credentials from the displayed terrain URL template", () => {
    assert.equal(
      viewshedTerrainMetadata(
        makeLayer({
          sourceKind: "viewshed",
          viewshed: {
            elevationSource: {
              identifier: "terrarium",
              urlTemplate: "https://terrain.example/{z}/{x}/{y}.png?token=secret&style=terrain",
            },
          },
        }),
      )?.elevationSourceUrlTemplate,
      "https://terrain.example/{z}/{x}/{y}.png?style=terrain",
    );
  });

  it("reads terrain provenance from a georeferenced raster viewshed layer (#4236)", () => {
    const metadata = {
      sourceKind: "maplibre-gl-raster",
      externalNativeLayer: true,
      ...viewshedLayerMetadata({
        lng: -122.4,
        lat: 37.8,
        radiusMeters: 2_000,
        observerHeightMeters: 1.8,
        observerGroundMeters: 42,
        curvature: resolveCurvature({}),
        dem: terrainDem(),
      }),
    };
    const rasterLayer: GeoLibreLayer = {
      ...makeLayer(metadata),
      type: "cog",
      source: { type: "raster" },
    };
    assert.deepEqual(viewshedTerrainMetadata(rasterLayer), {
      elevationSourceIdentifier: "terrarium",
      elevationSourceUrlTemplate: "https://terrain.example/{z}/{x}/{y}.png",
      terrainZoom: 14,
      terrainTiles: { loaded: 3, requested: 4 },
      samplingResolutionMeters: { x: 10, y: 8 },
    });
  });

  it("returns null for layers that are not viewshed results", () => {
    assert.equal(viewshedTerrainMetadata(makeLayer({ sourceKind: "raster" })), null);
  });

  it("formats cell sizes to four significant digits without rounding small values to zero", () => {
    assert.equal(formatViewshedResolutionMeters(12.34567, "en"), "12.35");
    assert.equal(formatViewshedResolutionMeters(0.00456789, "en"), "0.004568");
  });
});
