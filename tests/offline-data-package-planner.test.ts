import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type LayerType } from "@geolibre/core";
import {
  classifyLayerForOfflinePackage,
  classifyProjectLayers,
  computeBboxAreaKm2,
  computeLayerExtent,
  computeLayersExtent,
  estimateOfflinePackagePlan,
  expandOfflineTileUrl,
  filterFeatureCollectionToBbox,
  formatAreaKm2,
  geometryIntersectsBbox,
  hasAntimeridianImageExtent,
  isPackageableTileTemplate,
  isRemoteTileJsonTemplate,
  MAX_OFFLINE_PACKAGE_TILES,
  mercatorBboxForTile,
} from "../apps/geolibre-desktop/src/lib/offline-data-package-planner";

function makeLayer(
  overrides: Partial<GeoLibreLayer> & { id: string; type: LayerType },
): GeoLibreLayer {
  return {
    name: overrides.name ?? overrides.id,
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...overrides,
  };
}

describe("offline-data-package-planner", () => {
  describe("classifyLayerForOfflinePackage", () => {
    it("classifies inline GeoJSON, remote GeoJSON, and feature services as supported", () => {
      const inlineLayer = makeLayer({
        id: "inline",
        type: "geojson",
        geojson: { type: "FeatureCollection", features: [] },
      });
      const remoteLayer = makeLayer({
        id: "remote",
        type: "geojson",
        source: { type: "geojson", data: "https://example.com/data.geojson" },
      });
      const arcgisLayer = makeLayer({
        id: "arcgis-fs",
        type: "geojson",
        source: {
          type: "geojson",
          arcgisQueryUrl:
            "https://services.arcgis.com/org/arcgis/rest/services/Test/FeatureServer/0/query",
        },
      });
      const ogcLayer = makeLayer({
        id: "ogc-feat",
        type: "geojson",
        source: {
          type: "geojson",
          service: "ogc-features",
          baseUrl: "https://demo.pygeoapi.io/master",
          collectionId: "lakes",
        },
      });
      const wfsLayer = makeLayer({
        id: "wfs-feat",
        type: "geojson",
        source: {
          type: "geojson",
          service: "wfs",
          url: "https://example.com/wfs?service=WFS&request=GetFeature",
        },
      });

      const rInline = classifyLayerForOfflinePackage(inlineLayer);
      assert.equal(rInline.supported, true);
      if (rInline.supported) assert.equal(rInline.kind, "inline-vector");

      const rRemote = classifyLayerForOfflinePackage(remoteLayer);
      assert.equal(rRemote.supported, true);
      if (rRemote.supported) assert.equal(rRemote.kind, "remote-geojson");

      const rArcgis = classifyLayerForOfflinePackage(arcgisLayer);
      assert.equal(rArcgis.supported, true);
      if (rArcgis.supported) {
        assert.equal(rArcgis.kind, "feature-service");
        assert.equal(rArcgis.featureServiceKind, "arcgis");
      }

      const rOgc = classifyLayerForOfflinePackage(ogcLayer);
      assert.equal(rOgc.supported, true);
      if (rOgc.supported) {
        assert.equal(rOgc.kind, "feature-service");
        assert.equal(rOgc.featureServiceKind, "ogc-features");
      }

      const rWfs = classifyLayerForOfflinePackage(wfsLayer);
      assert.equal(rWfs.supported, true);
      if (rWfs.supported) {
        assert.equal(rWfs.kind, "feature-service");
        assert.equal(rWfs.featureServiceKind, "wfs");
      }
    });

    it("classifies raster tiles, vector tiles, and image overlays as supported", () => {
      const xyz = makeLayer({
        id: "xyz",
        type: "xyz",
        source: {
          type: "raster",
          tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"],
          minzoom: 2,
          maxzoom: 14,
        },
      });
      const wms = makeLayer({
        id: "wms",
        type: "wms",
        source: {
          type: "raster",
          tiles: ["https://example.com/wms?SERVICE=WMS&REQUEST=GetMap&BBOX={bbox-epsg-3857}"],
        },
      });
      const vt = makeLayer({
        id: "vt",
        type: "vector-tiles",
        source: { type: "vector", url: "https://tiles.example.com/tilejson.json" },
      });
      const img = makeLayer({
        id: "img",
        type: "image",
        source: {
          type: "image",
          url: "data:image/png;base64,iVBORw0KGgo=",
          coordinates: [
            [-10, 10],
            [10, 10],
            [10, -10],
            [-10, -10],
          ],
        },
      });

      const rXyz = classifyLayerForOfflinePackage(xyz);
      assert.equal(rXyz.supported, true);
      if (rXyz.supported) {
        assert.equal(rXyz.kind, "raster-tiles");
        assert.equal(rXyz.minzoom, 2);
        assert.equal(rXyz.maxzoom, 14);
      }

      const rWms = classifyLayerForOfflinePackage(wms);
      assert.equal(rWms.supported, true);
      if (rWms.supported) assert.equal(rWms.kind, "raster-tiles");

      const rVt = classifyLayerForOfflinePackage(vt);
      assert.equal(rVt.supported, true);
      if (rVt.supported) {
        assert.equal(rVt.kind, "vector-tiles");
        assert.equal(rVt.tileJsonUrl, "https://tiles.example.com/tilejson.json");
        assert.equal(rVt.scheme, undefined);
      }

      const vtExplicitTms = makeLayer({
        id: "vt-tms",
        type: "vector-tiles",
        source: {
          type: "vector",
          url: "https://tiles.example.com/tilejson.json",
          scheme: "tms",
        },
      });
      const rVtTms = classifyLayerForOfflinePackage(vtExplicitTms);
      assert.equal(rVtTms.supported, true);
      if (rVtTms.supported) {
        assert.equal(rVtTms.scheme, "tms");
      }

      const rImg = classifyLayerForOfflinePackage(img);
      assert.equal(rImg.supported, true);
      if (rImg.supported) assert.equal(rImg.kind, "image-overlay");
    });

    it("reports unsupported layer types with explicit reason codes", () => {
      const cases: Array<[GeoLibreLayer, string]> = [
        [
          makeLayer({
            id: "no-export",
            type: "geojson",
            geojson: { type: "FeatureCollection", features: [] },
            capabilities: { export: false },
          }),
          "exportRestricted",
        ],
        [
          makeLayer({
            id: "basemap",
            type: "xyz",
            source: { tiles: ["https://example.com/{z}/{x}/{y}.png"] },
            metadata: { sourceKind: "maplibre-basemap-control" },
          }),
          "basemapLayer",
        ],
        [
          makeLayer({
            id: "plugin-ext",
            type: "raster",
            source: { tiles: ["https://example.com/{z}/{x}/{y}.png"] },
            metadata: { externalNativeLayer: true },
          }),
          "pluginManaged",
        ],
        [makeLayer({ id: "stream", type: "streaming" }), "liveStream"],
        [makeLayer({ id: "lidar", type: "lidar" }), "threeDOrPointCloud"],
        [makeLayer({ id: "3dt", type: "3d-tiles" }), "threeDOrPointCloud"],
        [makeLayer({ id: "splat", type: "gaussian-splat" }), "threeDOrPointCloud"],
        [makeLayer({ id: "cog", type: "cog" }), "cloudRaster"],
        [makeLayer({ id: "zarr", type: "zarr" }), "cloudRaster"],
        [makeLayer({ id: "pmtiles", type: "pmtiles" }), "archiveLayer"],
        [makeLayer({ id: "mbtiles", type: "mbtiles" }), "archiveLayer"],
        [makeLayer({ id: "fgb", type: "flatgeobuf" }), "cloudVector"],
        [makeLayer({ id: "gpq", type: "geoparquet" }), "cloudVector"],
        [makeLayer({ id: "duck", type: "duckdb-query" }), "dynamicOverlay"],
        [makeLayer({ id: "deck", type: "deckgl-viz" }), "dynamicOverlay"],
        [makeLayer({ id: "vid", type: "video" }), "videoOverlay"],
        [makeLayer({ id: "arcgis-raw", type: "arcgis" }), "unsupportedSource"],
        [makeLayer({ id: "empty-xyz", type: "xyz", source: {} }), "unsupportedSource"],
        [makeLayer({ id: "empty-gj", type: "geojson", source: {} }), "unsupportedSource"],
        [
          makeLayer({
            id: "bad-image-corners",
            type: "image",
            source: {
              type: "image",
              url: "data:image/png;base64,iVBORw0KGgo=",
              coordinates: [null, null, null, null] as unknown as [number, number][],
            },
          }),
          "unsupportedSource",
        ],
        [
          makeLayer({
            id: "bad-image-nan",
            type: "image",
            source: {
              type: "image",
              url: "data:image/png;base64,iVBORw0KGgo=",
              coordinates: [
                [Number.NaN, 10],
                [10, 10],
                [10, -10],
                [-10, -10],
              ],
            },
          }),
          "unsupportedSource",
        ],
        [
          makeLayer({
            id: "inverted-zoom-xyz",
            type: "xyz",
            source: {
              type: "raster",
              tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"],
              minzoom: 12,
              maxzoom: 6,
            },
          }),
          "unsupportedSource",
        ],
        [
          makeLayer({
            id: "fractional-zoom-vt",
            type: "vector-tiles",
            source: {
              type: "vector",
              tiles: ["https://vt.example.com/{z}/{x}/{y}.pbf"],
              minzoom: 1.5,
            },
          }),
          "unsupportedSource",
        ],
      ];

      for (const [layer, expectedReason] of cases) {
        const result = classifyLayerForOfflinePackage(layer);
        assert.equal(result.supported, false, `expected ${layer.id} to be unsupported`);
        if (!result.supported) {
          assert.equal(result.reason, expectedReason, `wrong reason for ${layer.id}`);
        }
      }
    });

    it("partitions project layers in original order", () => {
      const layers = [
        makeLayer({
          id: "a",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [] },
        }),
        makeLayer({ id: "b", type: "streaming" }),
        makeLayer({
          id: "c",
          type: "xyz",
          source: { tiles: ["https://t.example/{z}/{x}/{y}.png"] },
        }),
      ];
      const { supported, unsupported } = classifyProjectLayers(layers);
      assert.deepEqual(
        supported.map((s) => s.layer.id),
        ["a", "c"],
      );
      assert.deepEqual(
        unsupported.map((u) => u.layer.id),
        ["b"],
      );
    });
  });

  describe("spatial helpers and tile URL expansion", () => {
    it("filters GeoJSON features to bbox while retaining geometry-less rows", () => {
      const fc: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122.4, 37.8] },
            properties: { id: "in" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10, 10] },
            properties: { id: "out" },
          },
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [-123, 37.5],
                [-122, 37.5],
              ],
            },
            properties: { id: "line-in" },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-122.5, 37.7],
                  [-122.3, 37.7],
                  [-122.3, 37.9],
                  [-122.5, 37.9],
                  [-122.5, 37.7],
                ],
              ],
            },
            properties: { id: "poly-in" },
          },
          {
            type: "Feature",
            geometry: {
              type: "GeometryCollection",
              geometries: [{ type: "Point", coordinates: [-122.45, 37.75] }],
            },
            properties: { id: "gc-in" },
          },
          {
            type: "Feature",
            geometry: null as unknown as GeoJSON.Geometry,
            properties: { id: "table-row" },
          },
        ],
      };

      const filtered = filterFeatureCollectionToBbox(fc, [-122.6, 37.6, -122.2, 37.95]);
      assert.deepEqual(
        filtered.features.map((f) => f.properties?.id),
        ["in", "poly-in", "gc-in", "table-row"],
      );
    });

    it("handles antimeridian-crossing bboxes", () => {
      assert.equal(
        geometryIntersectsBbox({ type: "Point", coordinates: [179.5, 0] }, [178, -5, -178, 5]),
        true,
      );
      assert.equal(
        geometryIntersectsBbox({ type: "Point", coordinates: [-179.5, 0] }, [178, -5, -178, 5]),
        true,
      );
      assert.equal(
        geometryIntersectsBbox({ type: "Point", coordinates: [0, 0] }, [178, -5, -178, 5]),
        false,
      );
    });

    it("computes bbox area in km2 and combined layer extents", () => {
      // ~1 deg x 1 deg at equator is ~12,300 km2
      const area = computeBboxAreaKm2([0, 0, 1, 1]);
      assert.ok(area > 12_000 && area < 12_500, `unexpected area ${area}`);
      assert.equal(computeBboxAreaKm2([0, 10, 1, 10]), 0);

      const ptLayer = makeLayer({
        id: "pt",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.4, 37.8] },
              properties: {},
            },
          ],
        },
      });
      const ext = computeLayerExtent(ptLayer);
      assert.ok(ext);
      assert.ok(ext[0] < -122.4 && ext[2] > -122.4);

      const tileLayer = makeLayer({
        id: "tile",
        type: "xyz",
        source: { bounds: [-123, 37, -121, 38], tiles: ["https://t.example/{z}/{x}/{y}.png"] },
      });
      const combined = computeLayersExtent([ptLayer, tileLayer]);
      assert.deepEqual(combined, [-123, 37, -121, 38]);
    });

    it("expands XYZ, TMS, quadkey, subdomain, and WMS bbox-epsg-3857 templates", () => {
      assert.equal(
        mercatorBboxForTile(0, 0, 0),
        "-20037508.342789244,-20037508.342789244,20037508.342789244,20037508.342789244",
      );
      assert.equal(
        expandOfflineTileUrl(
          "https://{s}.tiles.example/{z}/{x}/{y}{ratio}.png",
          { z: 2, x: 1, y: 3 },
          ["a", "b"],
        ),
        "https://a.tiles.example/2/1/3.png",
      );
      assert.equal(
        expandOfflineTileUrl("https://wms.example/wms?BBOX={bbox-epsg-3857}", { z: 0, x: 0, y: 0 }),
        "https://wms.example/wms?BBOX=-20037508.342789244,-20037508.342789244,20037508.342789244,20037508.342789244",
      );
      // TMS flips y relative to XYZ: at z=2, y=1 becomes (2^2 - 1) - 1 = 2.
      assert.equal(
        expandOfflineTileUrl(
          "https://tms.example/{z}/{x}/{y}.png",
          { z: 2, x: 1, y: 1 },
          undefined,
          "tms",
        ),
        "https://tms.example/2/1/2.png",
      );
      // Bing/quadkey expansion: z=2, x=1 (01b), y=3 (11b) -> bits (y1,x1)=(1,0)=2, (y0,x0)=(1,1)=3 -> "23".
      assert.equal(
        expandOfflineTileUrl("https://bing.example/tiles/a{quadkey}.jpeg", { z: 2, x: 1, y: 3 }),
        "https://bing.example/tiles/a23.jpeg",
      );
      assert.equal(formatAreaKm2(0.456, "en-US"), "0.46");
      assert.equal(formatAreaKm2(12.34, "en-US"), "12.3");
      assert.equal(formatAreaKm2(0.456, "de-DE"), "0,46");
      assert.equal(formatAreaKm2(12.34, "de-DE"), "12,3");
      assert.equal(formatAreaKm2(-5, "en-US"), "0");
      assert.equal(isPackageableTileTemplate("geolibre-offline-pkg://tile/p/l/{z}/{x}/{y}"), true);
      assert.equal(isRemoteTileJsonTemplate("https://tiles.example.com/{z}/{x}/{y}.pbf"), true);
      assert.equal(isRemoteTileJsonTemplate("geolibre-offline-pkg://tile/p/l/{z}/{x}/{y}"), false);
      assert.equal(isRemoteTileJsonTemplate("pmtiles://https://example.com/a.pmtiles"), false);
    });
  });

  describe("estimateOfflinePackagePlan", () => {
    it("computes accurate vector and tile breakdowns, clamped zoom ranges, and warnings", () => {
      const vecLayer = makeLayer({
        id: "vec",
        name: "Points",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.4, 37.8] },
              properties: { a: 1 },
            },
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [0, 0] },
              properties: { a: 2 },
            },
          ],
        },
      });
      const xyzLayer = makeLayer({
        id: "xyz",
        name: "Imagery",
        type: "xyz",
        source: {
          type: "raster",
          tiles: ["https://tiles.example/{z}/{x}/{y}.png"],
          minzoom: 0,
          maxzoom: 10,
        },
      });
      const unsupported = makeLayer({ id: "stream", name: "Live GPS", type: "streaming" });

      const plan = estimateOfflinePackagePlan({
        layers: [vecLayer, xyzLayer, unsupported],
        selectedLayerIds: new Set(["vec", "xyz"]),
        bbox: [-122.6, 37.6, -122.2, 37.95],
        minZoom: 8,
        maxZoom: 12,
      });

      assert.equal(plan.hasTileLayers, true);
      assert.equal(plan.selectedLayers.length, 2);
      assert.equal(plan.selectedLayers[0].featureCount, 1);
      assert.equal(plan.selectedLayers[0].totalFeatureCount, 2);
      assert.deepEqual(plan.selectedLayers[1].clampedZoomRange, { minZoom: 8, maxZoom: 10 });
      assert.ok(plan.totalTileCount > 0);
      assert.ok(plan.totalVectorBytes > 0);
      assert.ok(plan.totalTileBytes > 0);
      assert.equal(plan.totalEstimatedBytes, plan.totalVectorBytes + plan.totalTileBytes);
      assert.equal(plan.unsupportedLayers.length, 1);
      assert.equal(plan.unsupportedLayers[0].reason, "liveStream");

      // Huge zoom span triggers exceedsTileCap warning.
      const hugePlan = estimateOfflinePackagePlan({
        layers: [
          makeLayer({
            id: "global-xyz",
            type: "xyz",
            source: { tiles: ["https://tiles.example/{z}/{x}/{y}.png"] },
          }),
        ],
        selectedLayerIds: new Set(["global-xyz"]),
        bbox: [-180, -80, 180, 80],
        minZoom: 0,
        maxZoom: 8,
      });
      assert.ok(hugePlan.totalTileCount > MAX_OFFLINE_PACKAGE_TILES);
      assert.ok(hugePlan.warnings.includes("exceedsTileCap"));

      // TileJSON-only layer with unknown local maxzoom emits advisory provisionalTileCap
      // instead of hard-blocking exceedsTileCap before TileJSON limits are resolved.
      const provisionalPlan = estimateOfflinePackagePlan({
        layers: [
          makeLayer({
            id: "tilejson-vt",
            type: "vector-tiles",
            source: { type: "vector", url: "https://vt.example.com/tilejson.json" },
          }),
        ],
        selectedLayerIds: new Set(["tilejson-vt"]),
        bbox: [-180, -80, 180, 80],
        minZoom: 0,
        maxZoom: 8,
      });
      assert.ok(provisionalPlan.totalTileCount > MAX_OFFLINE_PACKAGE_TILES);
      assert.equal(provisionalPlan.warnings.includes("exceedsTileCap"), false);
      assert.equal(provisionalPlan.warnings.includes("provisionalTileCap"), true);

      // TileJSON layer with local maxzoom but missing minzoom is also provisional.
      const provisionalMinPlan = estimateOfflinePackagePlan({
        layers: [
          makeLayer({
            id: "tilejson-vt-min",
            type: "vector-tiles",
            source: { type: "vector", url: "https://vt.example.com/tilejson.json", maxzoom: 8 },
          }),
        ],
        selectedLayerIds: new Set(["tilejson-vt-min"]),
        bbox: [0, 0, 115, 80],
        minZoom: 0,
        maxZoom: 8,
      });
      assert.ok(provisionalMinPlan.totalTileCount > MAX_OFFLINE_PACKAGE_TILES);
      assert.equal(provisionalMinPlan.warnings.includes("exceedsTileCap"), false);
      assert.equal(provisionalMinPlan.warnings.includes("provisionalTileCap"), true);
    });

    it("rejects mixed {y}/{-y} templates during classification and avoids clipping antimeridian image extents", () => {
      const mixedXyz = makeLayer({
        id: "mixed-xyz",
        type: "xyz",
        source: { type: "raster", tiles: ["https://bad.example.com/{z}/{x}/{y}/{-y}.png"] },
      });
      const mixedListVt = makeLayer({
        id: "mixed-vt",
        type: "vector-tiles",
        source: {
          type: "vector",
          tiles: [
            "https://vt.example.com/{z}/{x}/{y}.pbf",
            "https://vt.example.com/{z}/{x}/{-y}.pbf",
          ],
        },
      });
      const goodXyz = makeLayer({
        id: "good-xyz",
        type: "xyz",
        source: { type: "raster", tiles: ["https://ok.example.com/{z}/{x}/{y}.png"] },
      });

      assert.equal(classifyLayerForOfflinePackage(mixedXyz).supported, false);
      assert.equal(classifyLayerForOfflinePackage(mixedListVt).supported, false);
      assert.equal(classifyLayerForOfflinePackage(goodXyz).supported, true);

      // Selecting mixed-template layer alongside a healthy layer cannot inflate definiteTileCount.
      const plan = estimateOfflinePackagePlan({
        layers: [mixedXyz, goodXyz],
        selectedLayerIds: new Set(["mixed-xyz", "good-xyz"]),
        bbox: [-1, -1, 1, 1],
        minZoom: 0,
        maxZoom: 0,
      });
      assert.equal(plan.selectedLayers.length, 1);
      assert.equal(plan.selectedLayers[0].layerId, "good-xyz");
      assert.equal(plan.unsupportedLayers.length, 1);
      assert.equal(plan.unsupportedLayers[0].layerId, "mixed-xyz");

      // Antimeridian-crossing image overlay (150E to 200E) must not silently crop to 180E.
      const wrappedImage = makeLayer({
        id: "wrapped-img",
        type: "image",
        source: {
          type: "image",
          url: "https://img.example.com/pacific.png",
          coordinates: [
            [150, 20],
            [200, 20],
            [200, -20],
            [150, -20],
          ],
        },
      });
      assert.equal(computeLayerExtent(wrappedImage), null);
      assert.equal(hasAntimeridianImageExtent([wrappedImage]), true);

      const normalImage = makeLayer({
        id: "normal-img",
        type: "image",
        source: {
          type: "image",
          url: "https://img.example.com/local.png",
          coordinates: [
            [-122.5, 37.9],
            [-122.3, 37.9],
            [-122.3, 37.7],
            [-122.5, 37.7],
          ],
        },
      });
      assert.deepEqual(computeLayerExtent(normalImage), [-122.5, 37.7, -122.3, 37.9]);
      assert.equal(hasAntimeridianImageExtent([normalImage]), false);
    });
  });
});
