import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { useAppStore } from "@geolibre/core";
import {
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type LayerStyle,
} from "../packages/core/src/types";
import { CesiumLayerSync, isCesiumSupportedLayerType } from "../packages/map/src/cesium-layer-sync";
import { labelBaseColors } from "../packages/map/src/cesium-labels";

// Verifies the store → Cesium reconciler against a fake Cesium namespace + viewer
// (the real engine never loads here — its import in the module is type-only). It
// exercises the create path for each supported layer kind, live appearance
// updates, rebuild-on-source-change, removal, and skipping unsupported kinds.

// --- fakes ----------------------------------------------------------------
function makeFakes() {
  const calls = {
    imageryAdded: [] as unknown[],
    imageryRemoved: [] as unknown[],
    imageryStack: [] as { url?: string }[],
    raiseToTopCount: 0,
    dataSourcesAdded: [] as unknown[],
    dataSourcesRemoved: [] as unknown[],
    primitivesAdded: [] as unknown[],
    primitivesRemoved: [] as unknown[],
    urlProviders: [] as Record<string, unknown>[],
    wmsProviders: [] as Record<string, unknown>[],
    arcgisProviders: [] as { url: unknown; options?: Record<string, unknown> }[],
    wmtsProviders: [] as Record<string, unknown>[],
    singleTileProviders: [] as { url: unknown; options?: Record<string, unknown> }[],
    geojsonLoads: [] as { data: unknown; options: Record<string, unknown> }[],
    tilesetUrls: [] as unknown[],
    cameraListeners: [] as (() => void)[],
    moveEndListeners: [] as (() => void)[],
    changedListeners: [] as (() => void)[],
    suspendEventsCount: 0,
    resumeEventsCount: 0,
  };

  const viewer = {
    clock: {
      currentTime: { dayNumber: 0, secondsOfDay: 0 },
    },
    camera: {
      moveEnd: mkEvent(calls.cameraListeners, calls.moveEndListeners),
      changed: mkEvent(calls.cameraListeners, calls.changedListeners),
    },
    scene: {
      canvas: { clientWidth: 800, clientHeight: 600, width: 800, height: 600 },
      primitives: {
        add: (p: unknown) => calls.primitivesAdded.push(p),
        remove: (p: unknown) => calls.primitivesRemoved.push(p),
      },
      requestRender: () => {},
    },
    dataSourceDisplay: {
      ready: true,
      getBoundingSphere: (_entity: unknown, _allowPartial: boolean, _result: unknown): number => 0,
    },
    imageryLayers: {
      addImageryProvider: (provider: unknown) => {
        const layer = {
          kind: "imagery",
          provider,
          url: (provider as { url?: string }).url,
          show: true,
          alpha: 1,
        };
        calls.imageryAdded.push(layer);
        calls.imageryStack.push(layer);
        return layer;
      },
      remove: (layer: unknown, _destroy?: boolean) => {
        calls.imageryRemoved.push(layer);
        const i = calls.imageryStack.indexOf(layer as { url?: string });
        if (i >= 0) calls.imageryStack.splice(i, 1);
      },
      raiseToTop: (layer: unknown) => {
        calls.raiseToTopCount++;
        const i = calls.imageryStack.indexOf(layer as { url?: string });
        if (i >= 0) calls.imageryStack.push(...calls.imageryStack.splice(i, 1));
      },
    },
    dataSources: {
      add: (ds: unknown) => {
        calls.dataSourcesAdded.push(ds);
        return Promise.resolve(ds);
      },
      remove: (ds: unknown, _destroy?: boolean) => calls.dataSourcesRemoved.push(ds),
    },
  };

  const Cesium = {
    GeographicTilingScheme: class {},
    WebMercatorTilingScheme: class {
      options?: Record<string, unknown>;
      constructor(options?: Record<string, unknown>) {
        this.options = options;
      }
    },
    Cartesian2: class {
      x: number;
      y: number;
      constructor(x: number, y: number) {
        this.x = x;
        this.y = y;
      }
    },
    BoundingSphere: class {
      center = { x: 0, y: 0, z: 0 };
      radius = 1;
    },
    BoundingSphereState: {
      DONE: 0,
      PENDING: 1,
      FAILED: 2,
    },
    UrlTemplateImageryProvider: class {
      url?: string;
      constructor(opts: Record<string, unknown>) {
        this.url = opts.url as string | undefined;
        calls.urlProviders.push(opts);
      }
    },
    WebMapServiceImageryProvider: class {
      url?: string;
      constructor(opts: Record<string, unknown>) {
        this.url = opts.url as string | undefined;
        calls.wmsProviders.push(opts);
      }
    },
    WebMapTileServiceImageryProvider: class {
      url?: string;
      constructor(opts: Record<string, unknown>) {
        this.url = opts.url as string | undefined;
        calls.wmtsProviders.push(opts);
      }
    },
    ArcGisMapServerImageryProvider: {
      fromUrl: (url: unknown, options?: Record<string, unknown>) => {
        calls.arcgisProviders.push({ url, options });
        const providerUrl =
          typeof url === "string" ? url : (url as { opts?: { url?: string } })?.opts?.url;
        return Promise.resolve({ url: providerUrl });
      },
    },
    SingleTileImageryProvider: {
      fromUrl: (url: unknown, options?: Record<string, unknown>) => {
        calls.singleTileProviders.push({ url, options });
        const providerUrl =
          typeof url === "string" ? url : (url as { opts?: { url?: string } })?.opts?.url;
        return Promise.resolve({ url: providerUrl });
      },
    },
    Rectangle: {
      fromDegrees: (west: number, south: number, east: number, north: number) => ({
        west,
        south,
        east,
        north,
      }),
    },
    GeoJsonDataSource: {
      load: (data: unknown, options: Record<string, unknown>) => {
        calls.geojsonLoads.push({ data, options });
        const features =
          (
            data as {
              features?: Array<{
                properties?: Record<string, unknown>;
                geometry?: { type?: string; coordinates?: unknown };
              }>;
            }
          )?.features ?? [];
        // GeoJsonDataSource flags a polygon whose ring carries Z as perPositionHeight.
        const polygonFor = (f: (typeof features)[number] | undefined) => {
          const ring = (f?.geometry?.coordinates as number[][][] | undefined)?.[0];
          const hasZ = f?.geometry?.type === "Polygon" && (ring?.[0]?.length ?? 0) > 2;
          return {
            material: options.fill,
            ...(hasZ ? { perPositionHeight: { getValue: () => true } } : {}),
          };
        };
        return Promise.resolve({
          kind: "geojson",
          show: true,
          entities: {
            suspendEvents: () => {
              calls.suspendEventsCount++;
            },
            resumeEvents: () => {
              calls.resumeEventsCount++;
            },
            values:
              features.length > 1
                ? features.map((f, i) => ({
                    properties: {
                      ...f.properties,
                      __geolibre_cesium_feature_index: { getValue: () => i },
                    },
                    show: true,
                    polygon: polygonFor(f),
                    polyline: { material: options.stroke },
                    billboard: { color: undefined },
                  }))
                : [
                    {
                      properties: {
                        ...(features[0]?.properties ?? {}),
                        __geolibre_cesium_feature_index: { getValue: (): number => 0 },
                      },
                      polygon: polygonFor(features[0]),
                      show: true,
                    },
                    {
                      properties: {
                        ...(features[0]?.properties ?? {}),
                        __geolibre_cesium_feature_index: { getValue: (): number => 0 },
                      },
                      polyline: { material: options.stroke },
                      show: true,
                    },
                    {
                      properties: {
                        ...(features[0]?.properties ?? {}),
                        __geolibre_cesium_feature_index: { getValue: (): number => 0 },
                      },
                      billboard: { color: undefined },
                      show: true,
                    },
                    {
                      properties: {
                        ...(features[0]?.properties ?? {}),
                        __geolibre_cesium_feature_index: { getValue: (): number => 0 },
                      },
                      label: {},
                      show: true,
                    },
                  ],
          },
        });
      },
    },
    HeightReference: {
      NONE: 0,
      CLAMP_TO_GROUND: 1,
      RELATIVE_TO_GROUND: 2,
    },
    JulianDate: {
      fromDate: (date: Date) => ({ date, isJulianDate: true }),
    },
    ColorMaterialProperty: class {
      constructor(public color: unknown) {}
    },
    ConstantProperty: class {
      constructor(public value: unknown) {}
    },
    Cesium3DTileset: {
      fromUrl: (url: unknown) => {
        calls.tilesetUrls.push(url);
        // `tileVisible` is Cesium's per-frame tile event; the fake records its
        // listeners so a test can hand one a tile the way a rendered frame does.
        const listeners = new Set<(tile: unknown) => void>();
        return Promise.resolve({
          kind: "tileset",
          show: true,
          style: undefined as unknown,
          destroy: () => {},
          modelMatrix: null,
          boundingSphere: { center: {} },
          tileVisible: {
            addEventListener: (listener: (tile: unknown) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          emitTileVisible: (tile: unknown) => {
            for (const listener of [...listeners]) listener(tile);
          },
          tileVisibleListenerCount: () => listeners.size,
        });
      },
    },
    Cesium3DTileStyle: class {
      constructor(public spec: unknown) {}
    },
    // Just enough geodesy for the tileset altitude offset: a "cartesian" is
    // the (lon, lat, height) it was made from, so a translation reads back as
    // the height difference.
    Cartographic: {
      fromCartesian: () => ({ longitude: 0.1, latitude: 0.9, height: 0 }),
    },
    Cartesian3: Object.assign(
      class {
        constructor(
          public x = 0,
          public y = 0,
          public z = 0,
        ) {}
      },
      {
        fromRadians: (x: number, y: number, z = 0) => ({ x, y, z }),
        subtract: (
          a: { x: number; y: number; z: number },
          b: { x: number; y: number; z: number },
          out: { x: number; y: number; z: number },
        ) => Object.assign(out, { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
      },
    ),
    Matrix4: {
      IDENTITY: { identity: true },
      clone: (m: object) => ({ ...m }),
      fromTranslation: (translation: unknown) => ({ translation }),
    },
    Color: {
      fromCssColorString: (css: string) => ({
        css,
        // Only rgba() carries an alpha of its own here; every other form is opaque.
        alpha: css.startsWith("rgba(") ? Number(/,\s*([\d.]+)\s*\)$/.exec(css)?.[1] ?? 1) : 1,
        withAlpha: (a: number) => ({ css, alpha: a }),
      }),
      WHITE: { withAlpha: (a: number) => ({ css: "WHITE", alpha: a }) },
    },
    Resource: class {
      constructor(public opts: Record<string, unknown>) {}
    },
  };

  // Flush the microtasks behind the async create paths (load → add / fromUrl).
  const flush = () => new Promise((r) => setTimeout(r, 0));

  return { calls, viewer, Cesium, flush };
}

type LayerPatch = Omit<Partial<GeoLibreLayer>, "style"> & { style?: Partial<LayerStyle> };

function mkLayer(over: LayerPatch): GeoLibreLayer {
  return {
    id: "l1",
    name: "layer",
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    metadata: {},
    ...over,
    style: { ...DEFAULT_LAYER_STYLE, ...over.style },
  };
}

/** A one-polygon GeoJSON layer, the shape the render-status tests need. */
function mkPolygonLayer(id: string, name: string): GeoLibreLayer {
  return mkLayer({
    id,
    name,
    type: "geojson",
    visible: true,
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name },
          geometry: {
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
          },
        },
      ],
    },
  });
}

/** A minimal Cesium `Event` stand-in that records its listeners in each of `bags`. */
function mkEvent(...bags: (() => void)[][]) {
  return {
    addEventListener: (fn: () => void) => {
      for (const bag of bags) bag.push(fn);
    },
    removeEventListener: (fn: () => void) => {
      for (const bag of bags) {
        const i = bag.indexOf(fn);
        if (i >= 0) bag.splice(i, 1);
      }
    },
  };
}

function newSync(
  f: ReturnType<typeof makeFakes>,
  readZoom?: () => number,
  deps?: ConstructorParameters<typeof CesiumLayerSync>[3],
) {
  // The fakes stand in for the Cesium namespace + Viewer (cast through unknown).
  return new CesiumLayerSync(
    f.Cesium as unknown as ConstructorParameters<typeof CesiumLayerSync>[0],
    f.viewer as unknown as ConstructorParameters<typeof CesiumLayerSync>[1],
    readZoom,
    deps,
  );
}

// --- tests -----------------------------------------------------------------
describe("CesiumLayerSync", () => {
  let f: ReturnType<typeof makeFakes>;
  beforeEach(() => {
    f = makeFakes();
  });

  it("renders a geojson layer as a draped GeoJsonDataSource", async () => {
    const sync = newSync(f);
    const fc = { type: "FeatureCollection", features: [{}] };
    sync.sync([mkLayer({ type: "geojson", geojson: fc as never, visible: true })]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.notEqual(f.calls.geojsonLoads[0].data, fc);
    assert.deepEqual(fc, { type: "FeatureCollection", features: [{}] });
    assert.equal(f.calls.geojsonLoads[0].options.clampToGround, true);
    assert.equal(f.calls.dataSourcesAdded.length, 1);
  });

  it("drops a legacy crs member Cesium cannot parse (#3476)", async () => {
    const sync = newSync(f);
    // GDAL writes CRS84 as `urn:ogc:def:crs:OGC::CRS84`, a spelling Cesium's
    // GeoJsonDataSource rejects with "Unknown crs name".
    const crs = { type: "name", properties: { name: "urn:ogc:def:crs:OGC::CRS84" } };
    const fc = { type: "FeatureCollection", crs, features: [{}] };
    sync.sync([mkLayer({ type: "geojson", geojson: fc as never, visible: true })]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal("crs" in (f.calls.geojsonLoads[0].data as object), false);
    assert.equal(fc.crs, crs, "the layer's own GeoJSON is not mutated");
    assert.equal(f.calls.dataSourcesAdded.length, 1);
  });

  it("renders every non-tile layer carrying GeoJSON through the GeoJSON path", async () => {
    const sync = newSync(f);
    const types = ["flatgeobuf", "geoparquet", "duckdb-query"] as const;
    const layers = types.map((type, index) =>
      mkLayer({
        id: `geojson-backed-${index}`,
        type,
        geojson: { type: "FeatureCollection", features: [{}] } as never,
      }),
    );

    sync.sync(layers);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, types.length);
    assert.equal(f.calls.dataSourcesAdded.length, types.length);
    for (const layer of layers) assert.equal(isCesiumSupportedLayerType(layer), true, layer.type);
  });

  it("renders a layer kind the module never names, keyed on the data alone", async () => {
    // The globe decides on `layer.geojson`, not on a list of blessed types, so
    // a producer that starts attaching a FeatureCollection to a kind this
    // module has never heard of renders with no change here. `"zarr"` and
    // `"lidar"` are only stand-ins for that: nothing populates their geojson
    // today, and this asserts the mechanism rather than either kind's behavior.
    const sync = newSync(f);
    const types = ["zarr", "lidar"] as const;
    const layers = types.map((type, index) =>
      mkLayer({
        id: `unlisted-${index}`,
        type,
        geojson: { type: "FeatureCollection", features: [{}] } as never,
      }),
    );

    sync.sync(layers);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, types.length);
    for (const layer of layers) assert.equal(isCesiumSupportedLayerType(layer), true, layer.type);
  });

  it("keeps an imagery layer on the imagery path despite a stray FeatureCollection", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      type: "xyz",
      geojson: { type: "FeatureCollection", features: [{}] } as never,
      source: { tiles: ["https://example.com/{z}/{x}/{y}.png"] },
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 0);
    assert.equal(f.calls.imageryAdded.length, 1);
  });

  it("keeps tile-backed vector layers 2D-only even if they carry incidental GeoJSON", async () => {
    const sync = newSync(f);
    const layers = ["vector-tiles", "pmtiles", "mbtiles", "arcgis"].map((type, index) =>
      mkLayer({
        id: `vector-tiles-${index}`,
        type: type as "vector-tiles" | "pmtiles" | "mbtiles" | "arcgis",
        geojson: { type: "FeatureCollection", features: [{}] } as never,
      }),
    );

    sync.sync(layers);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 0);
    for (const layer of layers) assert.equal(isCesiumSupportedLayerType(layer), false, layer.type);
  });

  it("keeps specialized non-GeoJSON layer kinds out of the plain GeoJSON path", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      type: "deckgl-viz",
      geojson: { type: "FeatureCollection", features: [{}] } as never,
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 0);
    assert.equal(isCesiumSupportedLayerType(layer), false);
  });

  it("draws a deck.gl viz record through the GeoJSON path without reloading on opacity", async () => {
    const sync = newSync(f);
    const viz = mkLayer({
      id: "viz",
      type: "deckgl-viz",
      source: { type: "deckgl-viz", data: [[-74, 40.7]] },
      metadata: {
        sourceKind: "deckgl-viz",
        externalDeckLayer: true,
        vizConfig: {
          layerKind: "scatterplot",
          format: "json-array",
          fieldMapping: { lng: 0, lat: 1 },
          style: { color: "#3b82f6", radius: 40 },
        },
      },
    });

    sync.sync([viz]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal(f.calls.dataSourcesAdded.length, 1);

    sync.sync([{ ...viz, opacity: 0.4 }]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1, "an opacity change reuses the data source");
    assert.deepEqual(sync.getRenderStatus().errors, []);
  });

  it("keeps ArcGIS vector tiles without a FeatureCollection marked 2D-only", () => {
    const layer = mkLayer({
      type: "arcgis",
      source: { url: "https://example.com/VectorTileServer" },
    });
    assert.equal(isCesiumSupportedLayerType(layer), false);
  });

  it("skips a geojson layer with no features", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({ type: "geojson", geojson: { type: "FeatureCollection", features: [] } as never }),
    ]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 0);
  });

  it("classifies empty GeoJSON-backed kinds as supported but not ready to render", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      type: "flatgeobuf",
      geojson: { type: "FeatureCollection", features: [] } as never,
    });

    assert.equal(isCesiumSupportedLayerType(layer), true);
    sync.sync([layer]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 0);
  });

  it("does not treat an empty GeoJSON-backed layer with incidental tiles as imagery", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      type: "flatgeobuf",
      geojson: { type: "FeatureCollection", features: [] } as never,
      source: { tiles: ["https://example.com/{z}/{x}/{y}.png"] },
    });

    sync.sync([layer]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 0);
    assert.equal(f.calls.imageryAdded.length, 0);
  });

  it("restyles a geojson layer's fill opacity in place without reloading", async () => {
    const sync = newSync(f);
    const fc = { type: "FeatureCollection", features: [{}] };
    const base = mkLayer({
      type: "geojson",
      geojson: fc as never,
      opacity: 1,
      style: { fillOpacity: 0.6 },
    });
    sync.sync([base]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: { polygon: { material: { color?: { alpha: number } } } }[] };
    };

    // Change only the layer opacity: no reload, no teardown — the fill alpha is
    // updated on the existing entity (0.6 fill opacity × 0.3 layer opacity).
    sync.sync([{ ...base, opacity: 0.3 }]);
    assert.equal(f.calls.geojsonLoads.length, 1, "opacity change must not reload");
    assert.equal(f.calls.dataSourcesRemoved.length, 0, "opacity change must not tear down");
    const alpha = ds.entities.values[0].polygon.material.color?.alpha;
    assert.ok(alpha !== undefined && Math.abs(alpha - 0.18) < 1e-9);
  });

  it("fades polygon fill, line stroke, and point markers by layer opacity", async () => {
    const sync = newSync(f);
    const fc = { type: "FeatureCollection", features: [{}] };
    sync.sync([
      mkLayer({
        type: "geojson",
        geojson: fc as never,
        opacity: 0.4,
        style: { fillOpacity: 0.5 },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: [
          { polygon: { material: { color: { alpha: number } } } },
          { polyline: { material: { color: { alpha: number } } } },
          {
            point: {
              color: { value: { alpha: number } };
              outlineColor: { value: { alpha: number } };
            };
          },
        ];
      };
    };
    const v = ds.entities.values;
    // fill = 0.5 fill opacity × 0.4 layer opacity; stroke = layer opacity. A
    // point draws as a circle (the 2D map's default), so its fill and outline
    // follow the polygon's fill and the line's stroke respectively.
    assert.ok(Math.abs(v[0].polygon.material.color.alpha - 0.2) < 1e-9);
    assert.ok(Math.abs(v[1].polyline.material.color.alpha - 0.4) < 1e-9);
    assert.ok(Math.abs(v[2].point.color.value.alpha - 0.2) < 1e-9);
    assert.ok(Math.abs(v[2].point.outlineColor.value.alpha - 0.4) < 1e-9);
  });

  it("fades labels by layer opacity without discarding the colour's own alpha", async () => {
    const sync = newSync(f);
    const fc = { type: "FeatureCollection", features: [{}] };
    sync.sync([
      mkLayer({
        type: "geojson",
        geojson: fc as never,
        opacity: 0.5,
        style: { labels: { ...DEFAULT_LAYER_STYLE.labels, color: "rgba(255, 0, 0, 0.2)" } },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: [
          unknown,
          unknown,
          unknown,
          {
            label: {
              fillColor: { value: { alpha: number } };
              outlineColor: { value: { alpha: number } };
            };
          },
        ];
      };
    };
    const label = ds.entities.values[3].label;
    // text = 0.2 colour alpha × 0.5 layer opacity; the opaque halo = layer opacity.
    assert.ok(Math.abs(label.fillColor.value.alpha - 0.1) < 1e-9);
    assert.ok(Math.abs(label.outlineColor.value.alpha - 0.5) < 1e-9);
  });

  it("fades a data-defined label opacity with a story fade", async () => {
    const sync = newSync(f);
    const fc = { type: "FeatureCollection", features: [{}] };
    sync.sync([
      mkLayer({
        id: "fade",
        type: "geojson",
        geojson: fc as never,
        opacity: 0.5,
        style: { labels: { ...DEFAULT_LAYER_STYLE.labels } },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ label?: { fillColor: { value: { alpha: number } } } }> };
    };
    const entity = ds.entities.values[3];
    const opaque = (css: string) => ({
      alpha: 1,
      withAlpha: (alpha: number) => ({ css, alpha }),
    });
    // As the labeler records a label with a data-defined opacity of 0.8.
    labelBaseColors.set(entity as never, {
      fill: opaque("#f00") as never,
      outline: opaque("#fff") as never,
      opacity: 0.8,
    });
    // Halfway from the layer's 0.5 down: the override fades by the same half.
    sync.setStoryLayerOpacity("fade", 0.25);
    assert.ok(Math.abs(entity.label!.fillColor.value.alpha - 0.4) < 1e-9);
    sync.setStoryLayerOpacity("fade", 0);
    assert.equal(entity.label!.fillColor.value.alpha, 0, "a fade to 0 hides it");
    sync.restoreStoryLayerStyles();
    assert.ok(Math.abs(entity.label!.fillColor.value.alpha - 0.8) < 1e-9);
  });

  it("renders xyz/raster tiles as an imagery layer with opacity + visibility", () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "x",
        type: "xyz",
        source: { tiles: ["https://t/{z}/{x}/{y}.png"], maxzoom: 18 },
        opacity: 0.5,
        visible: false,
      }),
    ]);
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(f.calls.urlProviders[0].url, "https://t/{z}/{x}/{y}.png");
    assert.equal(f.calls.imageryAdded.length, 1);
    const layer = f.calls.imageryAdded[0] as { alpha: number; show: boolean };
    assert.equal(layer.alpha, 0.5);
    assert.equal(layer.show, false);
  });

  it("renders a wms layer via WebMapServiceImageryProvider with its GetMap params", () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "w",
        type: "wms",
        source: {
          url: "https://wms/service",
          layers: "topo",
          styles: "boundaries",
          format: "image/jpeg",
          transparent: false,
          version: "1.3.0",
          tiles: ["ignored{bbox-epsg-3857}"],
        },
      }),
    ]);
    assert.equal(f.calls.wmsProviders.length, 1);
    assert.equal(f.calls.wmsProviders[0].url, "https://wms/service");
    assert.equal(f.calls.wmsProviders[0].layers, "topo");
    // The user's chosen style/format/version/transparent must pass through so
    // the globe matches the 2D map (not silent defaults).
    const params = f.calls.wmsProviders[0].parameters as Record<string, unknown>;
    assert.equal(params.styles, "boundaries");
    assert.equal(params.format, "image/jpeg");
    assert.equal(params.version, "1.3.0");
    assert.equal(params.transparent, false);
    assert.equal(f.calls.urlProviders.length, 0);
  });

  it("does not rebuild a tile layer when unrelated bounds or token metadata change", () => {
    // metadata.bounds is set broadly (raster/time-slider layers), and a tile URL
    // can carry an unrelated token= param; neither feeds a UrlTemplateImageryProvider.
    const sync = newSync(f);
    const base = mkLayer({
      id: "r",
      type: "raster",
      source: { tiles: ["https://tiles.host/{z}/{x}/{y}.png?token=abc"] },
      metadata: { bounds: [0, 0, 1, 1] },
    });
    sync.sync([base]);
    assert.equal(f.calls.urlProviders.length, 1);

    sync.sync([{ ...base, metadata: { bounds: [0, 0, 2, 2] } }]);
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(f.calls.imageryRemoved.length, 0);
  });

  it("draws a wms record whose tile is an ArcGIS REST export from that template", () => {
    // Earthdata GIS records an ImageServer as `source.url`; GetMap against it
    // returns no image, so the exportImage template is what draws.
    const sync = newSync(f);
    const tile =
      "https://gis.example/rest/services/X/ImageServer/exportImage?bbox={bbox-epsg-3857}&bboxSR=3857&f=image";
    sync.sync([
      mkLayer({
        id: "img",
        type: "wms",
        source: { url: "https://gis.example/rest/services/X/ImageServer", tiles: [tile] },
      }),
    ]);
    assert.equal(f.calls.wmsProviders.length, 0);
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(String(f.calls.urlProviders[0].url), tile);
  });

  it("treats a wms layer with only a service url as globe-supported", () => {
    // WebMapServiceImageryProvider defaults `layers` to "", so a url is enough —
    // a scripted or hand-edited project without `layers` must not read "2D only".
    const wms = mkLayer({ id: "w", type: "wms", source: { url: "https://wms.host/ows" } });
    assert.equal(isCesiumSupportedLayerType(wms), true);
    const sync = newSync(f);
    sync.sync([wms]);
    assert.equal(f.calls.wmsProviders.length, 1);
    assert.equal(f.calls.wmsProviders[0].layers, "");
  });

  it("re-asserts imagery stacking in store order after a middle-layer rebuild", () => {
    const sync = newSync(f);
    const A = mkLayer({ id: "a", type: "xyz", source: { tiles: ["a/{z}/{x}/{y}"] } });
    const B = mkLayer({ id: "b", type: "xyz", source: { tiles: ["b/{z}/{x}/{y}"] } });
    const C = mkLayer({ id: "c", type: "xyz", source: { tiles: ["c/{z}/{x}/{y}"] } });
    sync.sync([A, B, C]);
    // Rebuild the middle layer (its handle re-appends to the top); the reorder
    // pass must restore [a, b2, c] bottom-to-top instead of leaving [a, c, b2].
    sync.sync([A, { ...B, source: { tiles: ["b2/{z}/{x}/{y}"] } }, C]);
    assert.deepEqual(
      f.calls.imageryStack.map((l) => l.url),
      ["a/{z}/{x}/{y}", "b2/{z}/{x}/{y}", "c/{z}/{x}/{y}"],
    );
  });

  it("rebuilds a wms layer when a GetMap param (e.g. styles) changes", () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "w",
      type: "wms",
      source: { url: "https://wms/service", layers: "topo", styles: "a" },
    });
    sync.sync([base]);
    sync.sync([{ ...base, source: { ...base.source, styles: "b" } }]);
    assert.equal(f.calls.wmsProviders.length, 2);
    assert.equal(f.calls.imageryRemoved.length, 1);
    assert.equal((f.calls.wmsProviders[1].parameters as { styles: string }).styles, "b");
  });

  it("skips the imagery reorder pass when nothing affects stacking", () => {
    const sync = newSync(f);
    const A = mkLayer({ id: "a", type: "xyz", source: { tiles: ["a/{z}/{x}/{y}"] } });
    const B = mkLayer({ id: "b", type: "xyz", source: { tiles: ["b/{z}/{x}/{y}"] } });
    sync.sync([A, B]);
    const afterCreate = f.calls.raiseToTopCount;
    assert.ok(afterCreate > 0, "creating imagery re-asserts order");
    // A pure opacity change reruns sync() but must not touch imagery stacking.
    sync.sync([{ ...A, opacity: 0.5 }, B]);
    assert.equal(f.calls.raiseToTopCount, afterCreate, "no redundant reorder");
  });

  it("renders a 3d-tiles layer as a primitive from its tileset url", async () => {
    const sync = newSync(f);
    sync.sync([mkLayer({ id: "t", type: "3d-tiles", source: { url: "https://tiles/root.json" } })]);
    await f.flush();
    assert.equal(f.calls.tilesetUrls[0], "https://tiles/root.json");
    assert.equal(f.calls.primitivesAdded.length, 1);
  });

  it("classifies a tileset through Cesium3DTileStyle and clears it when nothing classifies", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "t",
      type: "3d-tiles",
      source: { url: "https://tiles/root.json" },
      style: {
        vectorStyleMode: "categorized",
        vectorStyleProperty: "kind",
        vectorStyleStops: [{ value: "school", color: "#ff0000" }],
        fillColor: "#cccccc",
      },
    });
    sync.sync([layer]);
    await f.flush();
    const tileset = f.calls.primitivesAdded[0] as { style?: { spec?: unknown } };
    assert.deepEqual((tileset.style as { spec: { color: unknown } }).spec.color, {
      conditions: [
        ['(String(${kind}) === "school")', "color('#ff0000', 1)"],
        ["true", "color('#cccccc', 1)"],
      ],
    });

    // Back to the default single-colour style at full opacity: the tileset must
    // draw its own colours again rather than keep the stale conditions.
    sync.sync([mkLayer({ id: "t", type: "3d-tiles", source: { url: "https://tiles/root.json" } })]);
    assert.equal(tileset.style, undefined);
  });

  it("moves a loaded tileset in place when its altitude offset changes", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "t",
      type: "3d-tiles",
      source: { url: "https://tiles/root.json", altitudeOffset: -43.5 },
    });
    sync.sync([layer]);
    await f.flush();
    const tileset = f.calls.primitivesAdded[0] as { modelMatrix: unknown };
    const height = () => (tileset.modelMatrix as { translation: { z: number } }).translation.z;
    assert.equal(height(), -43.5);

    // The Style panel's height field (#3107): no reload, just a new matrix.
    sync.sync([{ ...layer, source: { ...layer.source, altitudeOffset: 12 } }]);
    assert.equal(f.calls.tilesetUrls.length, 1, "the tileset is not rebuilt");
    assert.equal(f.calls.primitivesAdded.length, 1);
    assert.equal(height(), 12);

    // Back to zero restores the identity rather than leaving the last offset.
    sync.sync([{ ...layer, source: { ...layer.source, altitudeOffset: 0 } }]);
    assert.deepEqual(tileset.modelMatrix, { identity: true });
    assert.equal(f.calls.tilesetUrls.length, 1);
  });

  it("leaves a tileset's model matrix alone when it has no altitude offset", async () => {
    const sync = newSync(f);
    sync.sync([mkLayer({ id: "t", type: "3d-tiles", source: { url: "https://tiles/root.json" } })]);
    await f.flush();
    assert.equal((f.calls.primitivesAdded[0] as { modelMatrix: unknown }).modelMatrix, null);
  });

  it("fades a tileset with the layer opacity without tinting it", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "t",
        type: "3d-tiles",
        source: { url: "https://tiles/root.json" },
        opacity: 0.25,
      }),
    ]);
    await f.flush();
    const tileset = f.calls.primitivesAdded[0] as { style: { spec: { color: string } } };
    assert.equal(tileset.style.spec.color, "color('#ffffff', 0.25)");
  });

  it("publishes a tileset's attribute names once, from the first tile that has features", async () => {
    const published: Array<[string, string[]]> = [];
    const sync = newSync(f, undefined, {
      onTilesetFields: (layerId, fields) => published.push([layerId, fields]),
    });
    sync.sync([mkLayer({ id: "t", type: "3d-tiles", source: { url: "https://tiles/root.json" } })]);
    await f.flush();
    const tileset = f.calls.primitivesAdded[0] as {
      emitTileVisible: (tile: unknown) => void;
      tileVisibleListenerCount: () => number;
    };

    // A tile with no features (a tileset's interior nodes have none) says
    // nothing about the schema and must not end the discovery.
    tileset.emitTileVisible({ content: { featuresLength: 0 } });
    assert.deepEqual(published, []);
    assert.equal(tileset.tileVisibleListenerCount(), 1);

    tileset.emitTileVisible({
      content: {
        featuresLength: 4,
        getFeature: () => ({ getPropertyIds: () => ["height", "kind"] }),
      },
    });
    assert.deepEqual(published, [["t", ["height", "kind"]]]);
    assert.equal(tileset.tileVisibleListenerCount(), 0, "the listener is one-shot");
  });

  it("keeps the Google Maps API key header on a Google Photorealistic tileset", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "g",
        type: "3d-tiles",
        source: {
          url: "https://tile.googleapis.com/v1/3dtiles/root.json",
          // The 3D-tiles resolver keeps a real key present in the headers; this
          // asserts createTileset routes headers through it (a plain pass-through
          // would also work, but the store normally strips the key, so the
          // resolver's env fallback is what makes Google tiles load on the globe).
          requestHeaders: { "X-GOOG-API-KEY": "test-key" },
        },
      }),
    ]);
    await f.flush();
    const resource = f.calls.tilesetUrls[0] as {
      opts: { headers: Record<string, string> };
    };
    assert.equal(resource.opts.headers["X-GOOG-API-KEY"], "test-key");
  });

  it("refuses to send 3D Tiles request headers over plaintext, including child tiles", async () => {
    const sync = newSync(f);
    const tiles = (id: string, url: string) =>
      mkLayer({
        id,
        type: "3d-tiles",
        source: { url, requestHeaders: { Authorization: "Bearer t" } },
      });
    sync.sync([
      tiles("plain", "http://tiles.example/tileset.json"),
      tiles("secure", "https://tiles.example/tileset.json"),
    ]);
    await f.flush();
    assert.equal(f.calls.tilesetUrls.length, 1);
    const resource = f.calls.tilesetUrls[0] as {
      opts: { url: string; proxy: { getURL(url: string): string } };
    };
    assert.equal(resource.opts.url, "https://tiles.example/tileset.json");
    // Cesium applies the proxy to every derived request, child tiles included.
    const { proxy } = resource.opts;
    assert.equal(proxy.getURL("https://cdn.example/a.b3dm"), "https://cdn.example/a.b3dm");
    assert.equal(
      proxy.getURL("data:application/octet-stream;base64,AA=="),
      "data:application/octet-stream;base64,AA==",
    );
    assert.throws(() => proxy.getURL("http://cdn.example/a.b3dm"));
  });

  it("updates visibility in place without recreating the imagery layer", () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "x",
      type: "xyz",
      source: { tiles: ["u/{z}/{x}/{y}"] },
      visible: true,
    });
    sync.sync([base]);
    sync.sync([{ ...base, visible: false }]);
    assert.equal(f.calls.imageryAdded.length, 1); // created once
    assert.equal(f.calls.imageryRemoved.length, 0);
    assert.equal((f.calls.imageryAdded[0] as { show: boolean }).show, false);
  });

  it("rebuilds the imagery layer when the tile url changes", () => {
    const sync = newSync(f);
    const base = mkLayer({ id: "x", type: "xyz", source: { tiles: ["a/{z}/{x}/{y}"] } });
    sync.sync([base]);
    sync.sync([{ ...base, source: { tiles: ["b/{z}/{x}/{y}"] } }]);
    assert.equal(f.calls.imageryAdded.length, 2);
    assert.equal(f.calls.imageryRemoved.length, 1);
  });

  it("forwards min/maxzoom and rebuilds an xyz layer when they change", () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "x",
      type: "xyz",
      source: { tiles: ["u/{z}/{x}/{y}"], minzoom: 3, maxzoom: 18 },
    });
    sync.sync([base]);
    assert.equal(f.calls.urlProviders[0].minimumLevel, 3);
    assert.equal(f.calls.urlProviders[0].maximumLevel, 18);
    sync.sync([{ ...base, source: { ...base.source, maxzoom: 22 } }]);
    assert.equal(f.calls.imageryAdded.length, 2, "maxzoom change rebuilds");
    assert.equal(f.calls.urlProviders[1].maximumLevel, 22);
    sync.sync([{ ...base, source: { ...base.source, minzoom: 5, maxzoom: 22 } }]);
    assert.equal(f.calls.imageryAdded.length, 3, "minzoom change rebuilds");
    assert.equal(f.calls.urlProviders[2].minimumLevel, 5);
  });

  it("removes a layer's handle when it leaves the layer list", () => {
    const sync = newSync(f);
    sync.sync([mkLayer({ id: "x", type: "xyz", source: { tiles: ["u/{z}/{x}/{y}"] } })]);
    sync.sync([]);
    assert.equal(f.calls.imageryRemoved.length, 1);
  });

  it("reads a raster record's Esri-style tile template from source.url", async () => {
    // The Esri Wayback control mirrors its release as a raster record whose
    // `source.url` is a `{level}/{row}/{col}` template, as ArcGIS reads it.
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "wayback",
        type: "raster",
        source: {
          type: "raster",
          url: "https://wayback.example/tile/10/{level}/{row}/{col}",
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(
      String(f.calls.urlProviders[0].url),
      "https://wayback.example/tile/10/{z}/{y}/{x}",
    );
  });

  it("renders an arcgis MapServer layer via ArcGisMapServerImageryProvider.fromUrl", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "arc",
        type: "raster",
        sourcePath: "https://sampleserver6.arcgisonline.com/arcgis/rest/services/USA/MapServer",
        source: {
          tiles: [
            "https://sampleserver6.arcgisonline.com/arcgis/rest/services/USA/MapServer/export?token=secret-token",
          ],
          token: "secret-token",
        },
        metadata: {
          sourceKind: "arcgis-map-service",
          arcgisSublayers: "0,1",
          hasAccessToken: true,
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 1);
    assert.equal(
      f.calls.arcgisProviders[0].url,
      "https://sampleserver6.arcgisonline.com/arcgis/rest/services/USA/MapServer",
    );
    assert.equal(f.calls.arcgisProviders[0].options?.layers, "0,1");
    assert.equal(f.calls.arcgisProviders[0].options?.token, "secret-token");
    assert.equal(f.calls.imageryAdded.length, 1);
  });

  it("forwards requestHeaders on an arcgis layer via Cesium.Resource", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "arc",
        type: "raster",
        sourcePath: "https://secure.arcgis/MapServer",
        source: {
          tiles: ["https://secure.arcgis/MapServer/export"],
          requestHeaders: { Authorization: "Bearer token123" },
        },
        metadata: {
          sourceKind: "arcgis-map-service",
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 1);
    const res = f.calls.arcgisProviders[0].url as {
      opts: { url: string; headers: Record<string, string> };
    };
    assert.equal(res.opts.url, "https://secure.arcgis/MapServer");
    assert.equal(res.opts.headers["Authorization"], "Bearer token123");
  });

  it("rebuilds a layer when a variable its header references changes", async () => {
    const initial = useAppStore.getState().preferences;
    const setToken = (value: string) =>
      useAppStore.setState({
        preferences: {
          ...initial,
          environmentVariables: [{ key: "ARC_TOKEN", value, enabled: true, secret: false }],
        },
      });
    setToken("first");
    const sync = newSync(f);
    try {
      sync.sync([
        mkLayer({
          id: "arc",
          type: "raster",
          sourcePath: "https://secure.arcgis/MapServer",
          source: {
            tiles: ["https://secure.arcgis/MapServer/export"],
            requestHeaders: { Authorization: "Bearer ${ARC_TOKEN}" },
          },
          metadata: { sourceKind: "arcgis-map-service" },
        }),
      ]);
      await f.flush();
      setToken("second");
      await f.flush();
      const headers = f.calls.arcgisProviders.map(
        (provider) =>
          (provider.url as { opts: { headers: Record<string, string> } }).opts.headers[
            "Authorization"
          ],
      );
      assert.deepEqual(headers, ["Bearer first", "Bearer second"]);
    } finally {
      sync.destroy();
      useAppStore.setState({ preferences: initial });
    }
  });

  it("reads the arcgis token off the pre-built export tile url", async () => {
    // The Add ArcGIS Layer flow only ever bakes the token into the tile
    // template; `source.token` is never populated.
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "arc",
        type: "raster",
        sourcePath: "https://server/MapServer",
        source: { tiles: ["https://server/MapServer/export?bbox=1&token=secret-token&f=image"] },
        metadata: { sourceKind: "arcgis-map-service", hasAccessToken: true },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 1);
    assert.equal(f.calls.arcgisProviders[0].options?.token, "secret-token");
  });

  it("routes an arcgis image service through the tile template, not the MapServer provider", async () => {
    // ArcGisMapServerImageryProvider speaks `/export` + a MapServer capabilities
    // document; an ImageServer answers neither.
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "img",
        type: "raster",
        sourcePath: "https://server/ImageServer",
        source: { tiles: ["https://server/ImageServer/exportImage?f=image"] },
        metadata: { sourceKind: "arcgis-image-service" },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 0);
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(f.calls.urlProviders[0].url, "https://server/ImageServer/exportImage?f=image");
  });

  it("skips a layer whose request headers would go out over plaintext", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "insecure",
        type: "xyz",
        source: {
          tiles: ["http://tiles.example/{z}/{x}/{y}.png"],
          requestHeaders: { Authorization: "Bearer token123" },
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.urlProviders.length, 0);
    assert.equal(f.calls.imageryAdded.length, 0);
  });

  it("does not retry a failed provider on every unrelated sync pass", async () => {
    const sync = newSync(f);
    const bad = mkLayer({
      id: "insecure",
      type: "xyz",
      source: {
        tiles: ["http://tiles.example/{z}/{x}/{y}.png"],
        requestHeaders: { Authorization: "Bearer token123" },
      },
    });
    const other = mkLayer({ id: "ok", type: "xyz", source: { tiles: ["a/{z}/{x}/{y}"] } });
    sync.sync([bad, other]);
    await f.flush();
    assert.equal(f.calls.urlProviders.length, 1);

    // An unrelated change (opacity) re-runs sync for the whole pane; the failed
    // layer must not re-attempt its provider.
    sync.sync([bad, { ...other, opacity: 0.5 }]);
    await f.flush();
    assert.equal(f.calls.urlProviders.length, 1);
  });

  it("keeps both arcgis FeatureServer shapes out of imagery sync", async () => {
    // arcgis-layer.ts stores a FeatureServer two ways, and neither is imagery:
    // createArcGISStoreLayer() emits type "arcgis" (maplibre-arcgis renders it
    // natively, so it is 2D-only on the globe), while the paged query flow emits
    // a plain geojson layer tagged arcgis-feature-query, which the globe renders
    // through the GeoJsonDataSource path. Only type "raster" +
    // sourceKind "arcgis-map-service" may reach ArcGisMapServerImageryProvider.
    const native = mkLayer({
      id: "feat-native",
      type: "arcgis",
      sourcePath: "https://server/arcgis/rest/services/USA/FeatureServer/0",
      source: {
        url: "https://server/arcgis/rest/services/USA/FeatureServer/0",
        layerType: "feature",
        type: "geojson",
      },
      metadata: { sourceKind: "arcgis-feature-url", arcgisLayerType: "feature" },
    });
    const queried = mkLayer({
      id: "feat-query",
      type: "geojson",
      source: { type: "geojson", arcgisQueryUrl: "https://server/FeatureServer/0/query" },
      metadata: { sourceKind: "arcgis-feature-query" },
      geojson: { type: "FeatureCollection", features: [{}] } as never,
    });

    assert.equal(isCesiumSupportedLayerType(native), false);
    assert.equal(isCesiumSupportedLayerType(queried), true);

    const sync = newSync(f);
    sync.sync([native, queried]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 0);
    assert.equal(f.calls.imageryAdded.length, 0);
    // The queried layer still renders — via GeoJSON, not imagery.
    assert.equal(f.calls.geojsonLoads.length, 1);
  });

  it("renders an arcgis-tagged raster with no sourcePath via its tile template", async () => {
    // createImagery's ArcGIS branch needs a sourcePath for the service URL and
    // otherwise falls through to the generic tile-template branch; isSupported
    // must agree, or a hand-authored/MCP project that tags a plain raster
    // arcgis-map-service silently loses the globe rendering it had.
    const sync = newSync(f);
    const layer = mkLayer({
      id: "arc-tiles",
      type: "raster",
      source: { tiles: ["https://server/MapServer/tile/{z}/{y}/{x}"] },
      metadata: { sourceKind: "arcgis-map-service" },
    });
    assert.equal(isCesiumSupportedLayerType(layer), true);
    sync.sync([layer]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 0);
    assert.equal(f.calls.urlProviders.length, 1);
    assert.equal(f.calls.urlProviders[0].url, "https://server/MapServer/tile/{z}/{y}/{x}");
    assert.equal(f.calls.imageryAdded.length, 1);
  });

  it("rebuilds an arcgis layer when url or sublayers change", async () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "arc",
      type: "raster",
      sourcePath: "https://server/MapServer",
      source: { tiles: ["https://server/MapServer/export"] },
      metadata: { sourceKind: "arcgis-map-service", arcgisSublayers: "1,2" },
    });
    sync.sync([base]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 1);

    sync.sync([{ ...base, metadata: { ...base.metadata, arcgisSublayers: "1,2,3" } }]);
    await f.flush();
    assert.equal(f.calls.arcgisProviders.length, 2);
    assert.equal(f.calls.imageryRemoved.length, 1);
    assert.equal(f.calls.arcgisProviders[1].options?.layers, "1,2,3");
  });

  it("renders a capabilities-driven wmts layer via WebMapTileServiceImageryProvider", () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "wmts",
        type: "wmts",
        source: {
          url: "https://wmts.service/endpoint",
          layer: "ortho",
          style: "default",
          format: "image/png",
          tileMatrixSetID: "EPSG:3857",
          minzoom: 1,
          maxzoom: 19,
        },
      }),
    ]);
    assert.equal(f.calls.wmtsProviders.length, 1);
    assert.equal(f.calls.wmtsProviders[0].url, "https://wmts.service/endpoint");
    assert.equal(f.calls.wmtsProviders[0].layer, "ortho");
    assert.equal(f.calls.wmtsProviders[0].style, "default");
    assert.equal(f.calls.wmtsProviders[0].format, "image/png");
    assert.equal(f.calls.wmtsProviders[0].tileMatrixSetID, "EPSG:3857");
    assert.equal(f.calls.wmtsProviders[0].minimumLevel, 1);
    assert.equal(f.calls.wmtsProviders[0].maximumLevel, 19);
    assert.equal(f.calls.imageryAdded.length, 1);
  });

  it("reports a capabilities-driven wmts layer with no tileMatrixSetID as 2D only", () => {
    // Cesium throws on a missing tileMatrixSetID and a guessed one 404s per
    // tile, so an incomplete hand-authored entry must not read as globe-capable.
    const sync = newSync(f);
    const layer = mkLayer({
      id: "wmts",
      type: "wmts",
      source: { url: "https://wmts.service/endpoint", layer: "ortho" },
    });
    assert.equal(isCesiumSupportedLayerType(layer), true);
    sync.sync([layer]);
    assert.equal(f.calls.wmtsProviders.length, 0);
    assert.equal(f.calls.imageryAdded.length, 0);

    // A tile template needs no matrix-set negotiation, so it still renders.
    sync.sync([
      {
        ...layer,
        source: { ...layer.source, tiles: ["https://wmts.service/{z}/{x}/{y}.png"] },
      },
    ]);
    assert.equal(f.calls.urlProviders.length, 1);
  });

  it("rebuilds a wmts layer when tileMatrixSetID or layer changes", () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "wmts",
      type: "wmts",
      source: {
        url: "https://wmts.service/endpoint",
        layer: "l1",
        tileMatrixSetID: "setA",
      },
    });
    sync.sync([base]);
    assert.equal(f.calls.wmtsProviders.length, 1);
    sync.sync([{ ...base, source: { ...base.source, tileMatrixSetID: "setB" } }]);
    assert.equal(f.calls.wmtsProviders.length, 2);
    assert.equal(f.calls.imageryRemoved.length, 1);
    assert.equal(f.calls.wmtsProviders[1].tileMatrixSetID, "setB");

    // test tilingScheme change
    sync.sync([{ ...base, source: { ...base.source, tilingScheme: "GeographicTilingScheme" } }]);
    assert.equal(f.calls.wmtsProviders.length, 3);
    assert.equal(f.calls.imageryRemoved.length, 2);

    // test tileMatrixLabels change
    sync.sync([{ ...base, source: { ...base.source, tileMatrixLabels: ["0", "1", "2"] } }]);
    assert.equal(f.calls.wmtsProviders.length, 4);
    assert.equal(f.calls.imageryRemoved.length, 3);
  });

  it("places an image with Web Mercator rows on a Web Mercator tile", async () => {
    const sync = newSync(f);
    const corners = [
      [-10, 75],
      [20, 75],
      [20, 15],
      [-10, 15],
    ];
    sync.sync([
      mkLayer({
        id: "nc",
        type: "image",
        source: { url: "data:image/png;base64,AAA", coordinates: corners },
        metadata: { sourceKind: "netcdf-image", mercatorRows: true },
      }),
    ]);
    await f.flush();
    // Not the geographic single tile, which would stretch the rows evenly in latitude.
    assert.equal(f.calls.singleTileProviders.length, 0);
    const options = f.calls.urlProviders.at(-1) as {
      maximumLevel: number;
      rectangle: unknown;
      tilingScheme: { options: Record<string, { x: number; y: number }> };
    };
    assert.equal(options.maximumLevel, 0);
    assert.deepEqual(options.rectangle, { west: -10, south: 15, east: 20, north: 75 });
    const { rectangleSouthwestInMeters: sw, rectangleNortheastInMeters: ne } =
      options.tilingScheme.options;
    const meters = (degrees: number) => (6378137 * degrees * Math.PI) / 180;
    const y = (lat: number) => 6378137 * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    assert.ok(Math.abs(sw.x - meters(-10)) < 1e-6 && Math.abs(ne.x - meters(20)) < 1e-6);
    assert.ok(Math.abs(sw.y - y(15)) < 1e-6 && Math.abs(ne.y - y(75)) < 1e-6);
    assert.equal(f.calls.imageryAdded.length, 1);
  });

  it("reads a whole-world Web Mercator image's corners in order, not as an antimeridian crossing", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "nc-world",
        type: "image",
        source: {
          url: "data:image/png;base64,AAA",
          coordinates: [
            [-180, 85.0511287798066],
            [179.5, 85.0511287798066],
            [179.5, -85.0511287798066],
            [-180, -85.0511287798066],
          ],
        },
        metadata: { sourceKind: "netcdf-image", mercatorRows: true },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 0);
    const options = f.calls.urlProviders.at(-1) as { rectangle: unknown };
    assert.deepEqual(options.rectangle, {
      west: -180,
      south: -85.0511287798066,
      east: 179.5,
      north: 85.0511287798066,
    });
  });

  for (const [grid, west, east] of [
    ["whole-world", -180, 180],
    ["wide", -100, 100],
  ] as const) {
    it(`reads a ${grid} image's corners in order when its rows are evenly spaced in latitude`, async () => {
      // As a grid added to a map in another CRS is baked.
      const sync = newSync(f);
      sync.sync([
        mkLayer({
          id: "nc-latitude",
          type: "image",
          source: {
            url: "data:image/png;base64,AAA",
            coordinates: [
              [west, 90],
              [east, 90],
              [east, -90],
              [west, -90],
            ],
          },
          metadata: { sourceKind: "netcdf-image", mercatorRows: false },
        }),
      ]);
      await f.flush();
      assert.equal(f.calls.urlProviders.length, 0);
      const { rectangle } = f.calls.singleTileProviders.at(-1)?.options ?? {};
      assert.deepEqual(rectangle, { west, south: -90, east, north: 90 });
    });
  }

  it("renders an image layer via SingleTileImageryProvider from bounds or coordinates", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "img1",
        type: "image",
        source: {
          url: "https://images.org/photo.png",
        },
        metadata: {
          bounds: [-122.5, 37.5, -122.0, 38.0],
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 1);
    assert.equal(f.calls.singleTileProviders[0].url, "https://images.org/photo.png");
    assert.deepEqual(f.calls.singleTileProviders[0].options?.rectangle, {
      west: -122.5,
      south: 37.5,
      east: -122.0,
      north: 38.0,
    });
    assert.equal(f.calls.imageryAdded.length, 1);

    // Test with 4 corner coordinates (top-left, top-right, bottom-right, bottom-left)
    const sync2 = newSync(f);
    sync2.sync([
      mkLayer({
        id: "img2",
        type: "image",
        source: {
          url: "data:image/png;base64,AAA",
          coordinates: [
            [-10, 20],
            [5, 20],
            [5, 10],
            [-10, 10],
          ],
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 2);
    assert.deepEqual(f.calls.singleTileProviders[1].options?.rectangle, {
      west: -10,
      south: 10,
      east: 5,
      north: 20,
    });

    // Test antimeridian crossing (e.g. 179 to -179)
    const sync3 = newSync(f);
    sync3.sync([
      mkLayer({
        id: "img3",
        type: "image",
        source: {
          url: "data:image/png;base64,AAA",
          coordinates: [
            [179, 20],
            [-179, 20],
            [-179, 10],
            [179, 10],
          ],
        },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 3);
    assert.deepEqual(f.calls.singleTileProviders[2].options?.rectangle, {
      west: 179,
      south: 10,
      east: -179,
      north: 20,
    });
  });

  it("prefers corner coordinates over a plain min/max metadata.bounds", async () => {
    // cornersToBounds() (Georeferencer) and the KML ground-overlay importer both
    // cache metadata.bounds as a plain min/max, which inverts to a near-global
    // rectangle across the antimeridian. The corners are authoritative.
    const sync = newSync(f);
    const base = mkLayer({
      id: "img",
      type: "image",
      source: {
        url: "data:image/png;base64,AAA",
        coordinates: [
          [179, 20],
          [-179, 20],
          [-179, 10],
          [179, 10],
        ],
      },
      metadata: { bounds: [-179, 10, 179, 20] },
    });
    sync.sync([base]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 1);
    assert.deepEqual(f.calls.singleTileProviders[0].options?.rectangle, {
      west: 179,
      south: 10,
      east: -179,
      north: 20,
    });

    // A corner-only edit (a future edit-GCPs flow) rebuilds even though the
    // cached metadata.bounds is untouched.
    sync.sync([
      {
        ...base,
        source: {
          ...base.source,
          coordinates: [
            [178, 20],
            [-179, 20],
            [-179, 10],
            [178, 10],
          ],
        },
      },
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 2);
    assert.deepEqual(f.calls.singleTileProviders[1].options?.rectangle, {
      west: 178,
      south: 10,
      east: -179,
      north: 20,
    });
  });

  it("falls back to metadata.bounds when out-of-range corners can't be unwrapped", async () => {
    // A >180 degree spread that doesn't straddle zero (only reachable with
    // out-of-range longitudes from a hand-authored project) would leave
    // Math.min/max of an empty array — an infinite corner Cesium would throw on.
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "img",
        type: "image",
        source: {
          url: "data:image/png;base64,AAA",
          coordinates: [
            [0, 20],
            [200, 20],
            [200, 10],
            [0, 10],
          ],
        },
        metadata: { bounds: [0, 10, 20, 20] },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 1);
    assert.deepEqual(f.calls.singleTileProviders[0].options?.rectangle, {
      west: 0,
      south: 10,
      east: 20,
      north: 20,
    });
  });

  it("takes a NetCDF image's corners past ±180 as they are, not as an antimeridian crossing", async () => {
    // A grid over 100..360 is baked at -262..2. Swapping its edges, as for 179..-179,
    // would squeeze it into 2..98, the part of the world it leaves out.
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "img",
        type: "image",
        source: {
          url: "data:image/png;base64,AAA",
          coordinates: [
            [-262, 20],
            [2, 20],
            [2, 10],
            [-262, 10],
          ],
        },
        metadata: { sourceKind: "netcdf-image" },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 1);
    assert.deepEqual(f.calls.singleTileProviders[0].options?.rectangle, {
      west: -262,
      south: 10,
      east: 2,
      north: 20,
    });
  });

  it("rebuilds an image layer when url or bounds change", async () => {
    const sync = newSync(f);
    const base = mkLayer({
      id: "img",
      type: "image",
      source: {
        url: "https://images.org/a.png",
      },
      metadata: { bounds: [0, 0, 10, 10] },
    });
    sync.sync([base]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 1);

    sync.sync([{ ...base, metadata: { ...base.metadata, bounds: [0, 0, 15, 15] } }]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 2);
    assert.equal(f.calls.imageryRemoved.length, 1);
  });

  it("skips an image layer missing bounds or coordinates", async () => {
    const sync = newSync(f);
    sync.sync([
      mkLayer({
        id: "img",
        type: "image",
        source: { url: "https://images.org/a.png" },
      }),
    ]);
    await f.flush();
    assert.equal(f.calls.singleTileProviders.length, 0);
    assert.equal(f.calls.imageryAdded.length, 0);
  });

  it("re-asserts imagery stacking after an async provider resolves", async () => {
    const sync = newSync(f);
    const A = mkLayer({ id: "a", type: "xyz", source: { tiles: ["a/{z}/{x}/{y}"] } });
    const B = mkLayer({
      id: "b",
      type: "raster",
      sourcePath: "https://server/MapServer",
      metadata: { sourceKind: "arcgis-map-service" },
      source: { tiles: ["https://server/MapServer/export"] },
    });
    const C = mkLayer({ id: "c", type: "xyz", source: { tiles: ["c/{z}/{x}/{y}"] } });
    sync.sync([A, B, C]);
    await f.flush();
    assert.deepEqual(
      f.calls.imageryStack.map((l) => l.url),
      ["a/{z}/{x}/{y}", "https://server/MapServer", "c/{z}/{x}/{y}"],
    );
  });

  it("classifies supported vs 2D-only layer kinds", () => {
    for (const type of [
      "geojson",
      "xyz",
      "raster",
      "wms",
      "wmts",
      "image",
      "3d-tiles",
      "zarr",
    ] as const) {
      assert.equal(isCesiumSupportedLayerType(mkLayer({ type })), true, type);
    }
    for (const type of ["pmtiles", "mbtiles", "lidar", "gaussian-splat", "deckgl-viz"] as const) {
      assert.equal(isCesiumSupportedLayerType(mkLayer({ type })), false, type);
    }
  });

  it("skips unsupported layer kinds", () => {
    const sync = newSync(f);
    const layers = [
      // A PMTiles layer without a source to read is neither draped nor bridged.
      mkLayer({ id: "p", type: "pmtiles", source: {} }),
      // A Zarr kind the globe draws, but with no store or variable to open.
      mkLayer({ id: "z", type: "zarr", source: {} }),
      mkLayer({ id: "a", type: "arcgis", source: { tiles: ["https://a/{z}/{x}/{y}.pbf"] } }),
    ];
    sync.sync(layers);
    assert.equal(f.calls.imageryAdded.length, 0);
    assert.equal(f.calls.primitivesAdded.length, 0);
    // The kind-level predicate the UI uses to flag "2D only" layers agrees,
    // except for the Zarr kind, which is supported once it names a store.
    assert.deepEqual(
      layers.filter((l) => !isCesiumSupportedLayerType(l)).map((l) => l.id),
      ["p", "a"],
    );
  });

  it("loads ordinary 2D GeoJSON with clampToGround: true", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "flat",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal(f.calls.geojsonLoads[0].options.clampToGround, true);
  });

  it("renders extruded polygons with clampToGround: false, extrudedHeight, base height, and RELATIVE_TO_GROUND", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "buildings",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "b1",
            properties: { height: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        extrusionEnabled: true,
        extrusionHeightProperty: "height",
        extrusionHeightScale: 2,
        extrusionBase: 5,
        extrusionColor: "#ff0000",
        extrusionOpacity: 0.9,
      },
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal(f.calls.geojsonLoads[0].options.clampToGround, false);

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon: {
            extrudedHeight: { value: number };
            height: { value: number };
            heightReference: { value: number };
            extrudedHeightReference: { value: number };
            material: { color: { css: string; alpha: number } };
          };
        }>;
      };
    };
    assert.ok(ds, "dataSource should be added");
    const poly = ds.entities.values[0]?.polygon;
    assert.ok(poly, "polygon should be present");
    // As on the 2D map the height is the roof altitude: 10 * 2 = 20, above
    // the 5 m base (not 10 * 2 + 5).
    assert.equal(poly.extrudedHeight.value, 20);
    assert.equal(poly.height.value, 5);
    assert.equal(poly.heightReference.value, 2);
    assert.equal(poly.extrudedHeightReference.value, 2);
    assert.equal(poly.material.color.css, "#ff0000");
    assert.equal(poly.material.color.alpha, 0.9);
  });

  it("scales the height property when the height expression throws", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "throwing-height",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "b1",
            // `to-number` of "abc" throws at evaluation time.
            properties: { height: 10, label: "abc" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        extrusionEnabled: true,
        extrusionHeightProperty: "height",
        extrusionHeightScale: 2,
        extrusionAdvancedStyleEnabled: true,
        extrusionHeightExpression: '["to-number", ["get", "label"]]',
      },
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ polygon: { extrudedHeight: { value: number } } }> };
    };
    assert.equal(ds.entities.values[0].polygon.extrudedHeight.value, 20);
  });

  it("puts each roof a floor height above its base", async () => {
    const sync = newSync(f);
    const floor = (id: string, level: number) => ({
      type: "Feature" as const,
      id,
      properties: { level, height: 99 },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    });
    const layer = mkLayer({
      id: "floor-height",
      type: "geojson",
      geojson: { type: "FeatureCollection", features: [floor("b", -1), floor("f1", 1)] },
      style: {
        extrusionEnabled: true,
        extrusionHeightProperty: "height",
        extrusionBase: 2,
        extrusionBaseProperty: "level",
        extrusionBaseScale: 5,
        extrusionFloorHeight: 4,
      },
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon: { extrudedHeight: { value: number }; height: { value: number } };
        }>;
      };
    };
    assert.deepEqual(
      ds.entities.values.map((e) => [e.polygon.height.value, e.polygon.extrudedHeight.value]),
      [
        [0, 4],
        [7, 11],
      ],
    );
  });

  it("falls back to the flat base when the base expression throws", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "throwing-base",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "b1",
            properties: { height: 20, level: "mezzanine" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        extrusionEnabled: true,
        extrusionHeightProperty: "height",
        extrusionBase: 4,
        extrusionAdvancedStyleEnabled: true,
        // `to-number` of "mezzanine" throws at evaluation time.
        extrusionBaseExpression: '["*", ["to-number", ["get", "level"]], 3]',
      },
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ polygon: { height: { value: number } } }> };
    };
    assert.equal(ds.entities.values[0].polygon.height.value, 4);
  });

  it("stacks floors from a data-driven extrusion base", async () => {
    const sync = newSync(f);
    const floor = (id: string, level: number) => ({
      type: "Feature" as const,
      id,
      properties: { level, top: level * 3.5 + 3 },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    });
    const layer = mkLayer({
      id: "floors",
      type: "geojson",
      geojson: { type: "FeatureCollection", features: [floor("f0", 0), floor("f2", 2)] },
      style: {
        extrusionEnabled: true,
        extrusionHeightProperty: "top",
        extrusionBaseProperty: "level",
        extrusionBaseScale: 3.5,
      },
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon: { extrudedHeight: { value: number }; height: { value: number } };
        }>;
      };
    };
    const polys = ds.entities.values.map((entity) => entity.polygon);
    assert.deepEqual(
      polys.map((p) => [p.height.value, p.extrudedHeight.value]),
      [
        [0, 3],
        [7, 10],
      ],
    );
  });

  it("evaluates advanced extrusion expressions for height and color", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "buildings-expr",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "b1",
            properties: { floors: 4, type: "commercial" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        extrusionEnabled: true,
        extrusionAdvancedStyleEnabled: true,
        extrusionHeightExpression: '["*", ["get", "floors"], 3]',
        extrusionColorExpression:
          '["case", ["==", ["get", "type"], "commercial"], "#0000ff", "#00ff00"]',
      },
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon: {
            extrudedHeight: { value: number };
            material: { color: { css: string } };
          };
        }>;
      };
    };
    const poly = ds.entities.values[0]?.polygon;
    assert.ok(poly, "polygon should be present");
    // floors: 4 * 3 = 12
    assert.equal(poly.extrudedHeight.value, 12);
    assert.equal(poly.material.color.css, "rgba(0,0,255,1)");
  });

  it("renders layers with 3D coordinates using clampToGround: false, vertical scale, offset, and RELATIVE_TO_GROUND", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "track-3d",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "t1",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0, 100],
                [1, 1, 200],
              ],
            },
          },
        ],
      },
      style: {
        elevation3dEnabled: true,
        elevation3dVerticalScale: 2,
        elevation3dOffset: 50,
      },
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal(f.calls.geojsonLoads[0].options.clampToGround, false);

    const loadedData = f.calls.geojsonLoads[0].data as {
      features: Array<{ geometry: { coordinates: number[][] } }>;
    };
    // Z transformed: 100 * 2 + 50 = 250, 200 * 2 + 50 = 450
    assert.deepEqual(loadedData.features[0].geometry.coordinates, [
      [0, 0, 250],
      [1, 1, 450],
    ]);
  });

  it("rebuilds GeoJsonDataSource when extrusion or elevation style properties change", async () => {
    const sync = newSync(f);
    const baseLayer = mkLayer({
      id: "poly",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { h: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        fillColor: "#3b82f6",
        extrusionEnabled: false,
      },
    });

    sync.sync([baseLayer]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);

    // Toggling extrusionEnabled forces rebuild
    sync.sync([{ ...baseLayer, style: { ...baseLayer.style, extrusionEnabled: true } }]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 2);

    // Modifying extrusionHeightScale forces rebuild
    sync.sync([
      {
        ...baseLayer,
        style: { ...baseLayer.style, extrusionEnabled: true, extrusionHeightScale: 5 },
      },
    ]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 3);

    // Each elevation setting forces a rebuild on its own.
    sync.sync([{ ...baseLayer, style: { ...baseLayer.style, elevation3dEnabled: true } }]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 4);

    sync.sync([
      {
        ...baseLayer,
        style: { ...baseLayer.style, elevation3dEnabled: true, elevation3dVerticalScale: 3 },
      },
    ]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 5);

    sync.sync([
      {
        ...baseLayer,
        style: {
          ...baseLayer.style,
          elevation3dEnabled: true,
          elevation3dVerticalScale: 3,
          elevation3dOffset: 20,
        },
      },
    ]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 6);
  });

  it("restyles extrusion opacity in place instead of rebuilding the data source", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "poly-ext-opacity",
      type: "geojson",
      opacity: 1,
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { height: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: { extrusionEnabled: true, extrusionColor: "#ff0000", extrusionOpacity: 0.9 },
    });
    sync.sync([layer]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads.length, 1);
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{ polygon?: { material: { color: { css: string; alpha: number } } } }>;
      };
    };
    const poly = ds.entities.values.find((e) => e.polygon)?.polygon;
    assert.ok(poly);
    assert.equal(poly.material.color.alpha, 0.9);

    sync.sync([{ ...layer, style: { ...layer.style, extrusionOpacity: 0.3 } }]);
    await f.flush();
    // No reload: the alpha is re-applied on the existing entities.
    assert.equal(f.calls.geojsonLoads.length, 1);
    assert.equal(poly.material.color.css, "#ff0000");
    assert.ok(Math.abs(poly.material.color.alpha - 0.3) < 1e-9);
  });

  it("gives Z points and lines a terrain-relative reference alongside extruded polygons", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "buildings-and-pois",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { height: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [2, 2, 30] } },
        ],
      },
      style: { extrusionEnabled: true },
    });
    sync.sync([layer]);
    await f.flush();
    assert.equal(f.calls.geojsonLoads[0].options.clampToGround, false);
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon: { extrudedHeight: { value: number }; heightReference?: { value: number } };
          point: { heightReference?: { value: number } };
          polyline: { clampToGround?: { value: boolean } };
        }>;
      };
    };
    const [building, poi] = ds.entities.values;
    assert.equal(building.polygon.extrudedHeight.value, 10);
    // transformGeojsonElevation normalises every position to [x, y, z], so the
    // 2D building ring becomes a perPositionHeight polygon (z = 0) that Cesium
    // extrudes from the ellipsoid; it takes no terrain reference.
    assert.equal(building.polygon.heightReference, undefined);
    // The Z point/line entities are not left as absolute ellipsoid heights.
    assert.equal(poi.point.heightReference?.value, 2);
    assert.equal(poi.polyline.clampToGround?.value, false);
  });

  it("leaves height references off polygons whose ring carries Z (perPositionHeight)", async () => {
    const sync = newSync(f);
    const zRing = [
      [0, 0, 100],
      [1, 0, 100],
      [1, 1, 100],
      [0, 0, 100],
    ];
    const layer = mkLayer({
      id: "poly-z",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { height: 10 },
            geometry: { type: "Polygon", coordinates: [zRing] },
          },
        ],
      },
    });

    // Cesium ignores heightReference on a perPositionHeight polygon (with a
    // console warning), so the elevation path must leave it unset and keep the
    // vertices' own heights.
    sync.sync([layer]);
    await f.flush();
    const flat = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon?: { heightReference?: unknown; height?: unknown };
          point?: { heightReference?: { value: number } };
        }>;
      };
    };
    const zPolygon = flat.entities.values.find((e) => e.polygon)?.polygon;
    assert.ok(zPolygon);
    assert.equal(zPolygon.heightReference, undefined);
    // Point entities in the same layer still get the terrain-relative reference.
    assert.equal(flat.entities.values.find((e) => e.point)?.point?.heightReference?.value, 2);

    // The extrusion path likewise skips height/heightReference on it and, since
    // Cesium reads extrudedHeight as an absolute altitude there, lifts the roof
    // above the ring's own height (100 m + 10 m) rather than extruding down to 10 m.
    sync.sync([
      {
        ...layer,
        style: { ...layer.style, extrusionEnabled: true, extrusionHeightProperty: "height" },
      },
    ]);
    await f.flush();
    const extruded = f.calls.dataSourcesAdded[1] as {
      entities: {
        values: Array<{
          polygon?: {
            heightReference?: unknown;
            extrudedHeightReference?: unknown;
            height?: unknown;
            extrudedHeight?: { value: number };
          };
        }>;
      };
    };
    const ext = extruded.entities.values.find((e) => e.polygon)?.polygon;
    assert.ok(ext);
    assert.equal(ext.extrudedHeight?.value, 110);
    assert.equal(ext.height, undefined);
    assert.equal(ext.heightReference, undefined);
    assert.equal(ext.extrudedHeightReference, undefined);
  });

  it("lifts the vertices of a Z polygon by the extrusion base (#3346)", async () => {
    // A "cartesian" here is the (lon, lat, height) it came from, and the fake
    // GeoJsonDataSource gives the polygon its ring as that hierarchy.
    const cesium = f.Cesium as unknown as Record<string, unknown>;
    cesium.Cartographic = {
      fromCartesian: (p: { x: number; y: number; z: number }) => ({
        longitude: p.x,
        latitude: p.y,
        height: p.z,
      }),
    };
    cesium.PolygonHierarchy = class {
      constructor(
        public positions: unknown[],
        public holes: unknown[] = [],
      ) {}
    };
    const load = f.Cesium.GeoJsonDataSource.load;
    f.Cesium.GeoJsonDataSource.load = async (data, options) => {
      const ds = await load(data, options);
      for (const entity of ds.entities.values as Array<{ polygon?: Record<string, unknown> }>) {
        if (entity.polygon?.perPositionHeight) {
          entity.polygon.hierarchy = {
            getValue: () => ({
              positions: [
                { x: 0, y: 0, z: 100 },
                { x: 1, y: 0, z: 100 },
                { x: 1, y: 1, z: 100 },
              ],
              holes: [{ positions: [{ x: 0.5, y: 0.2, z: 100 }], holes: [] }],
            }),
          };
        }
      }
      return ds;
    };
    const sync = newSync(f);
    const zRing = [
      [0, 0, 100],
      [1, 0, 100],
      [1, 1, 100],
      [0, 0, 100],
    ];
    sync.sync([
      mkLayer({
        id: "floor-z",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { level: 2, top: 10 },
              geometry: { type: "Polygon", coordinates: [zRing] },
            },
          ],
        },
        style: {
          extrusionEnabled: true,
          extrusionHeightProperty: "top",
          extrusionBaseProperty: "level",
          extrusionBaseScale: 3,
        },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{
          polygon?: {
            hierarchy?: { value: { positions: Array<{ z: number }> } };
            extrudedHeight?: { value: number };
          };
        }>;
      };
    };
    const polygon = ds.entities.values.find((e) => e.polygon)?.polygon;
    assert.ok(polygon);
    // The floor moves from the vertices' 100 m up by the 6 m base, as the 2D
    // map starts the floor at its base; the roof stays at ring top + 10 m.
    assert.deepEqual(
      polygon.hierarchy?.value.positions.map((p) => p.z),
      [106, 106, 106],
    );
    assert.equal(polygon.extrudedHeight?.value, 110);
  });

  it("re-offsets a Z polygon from its loaded vertices when a zoom base changes (#3346)", async () => {
    const cesium = f.Cesium as unknown as Record<string, unknown>;
    cesium.Cartographic = {
      fromCartesian: (p: { x: number; y: number; z: number }) => ({
        longitude: p.x,
        latitude: p.y,
        height: p.z,
      }),
    };
    cesium.PolygonHierarchy = class {
      constructor(
        public positions: unknown[],
        public holes: unknown[] = [],
      ) {}
    };
    const load = f.Cesium.GeoJsonDataSource.load;
    f.Cesium.GeoJsonDataSource.load = async (data, options) => {
      const ds = await load(data, options);
      for (const entity of ds.entities.values as Array<{ polygon?: Record<string, unknown> }>) {
        if (entity.polygon?.perPositionHeight) {
          entity.polygon.hierarchy = {
            getValue: () => ({
              positions: [
                { x: 0, y: 0, z: 100 },
                { x: 1, y: 0, z: 100 },
              ],
              holes: [{ positions: [{ x: 0.5, y: 0.2, z: 100 }], holes: [] }],
            }),
          };
        }
      }
      return ds;
    };
    let zoom = 16;
    const sync = newSync(f, () => zoom);
    sync.sync([
      mkLayer({
        id: "zoom-base-z",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { top: 10 },
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [0, 0, 100],
                    [1, 0, 100],
                    [1, 1, 100],
                    [0, 0, 100],
                  ],
                ],
              },
            },
          ],
        },
        style: {
          extrusionEnabled: true,
          extrusionHeightProperty: "top",
          extrusionAdvancedStyleEnabled: true,
          extrusionBaseExpression: '["step", ["zoom"], 0, 15, 5, 17, 8]',
        },
      }),
    ]);
    await f.flush();
    type Hier = { positions: Array<{ z: number }>; holes: Hier[] };
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ polygon?: { hierarchy?: { value?: Hier } } }> };
    };
    const heights = () => {
      const h = ds.entities.values.find((e) => e.polygon)?.polygon?.hierarchy;
      const value = (
        h && "value" in h ? h.value : (h as { getValue: () => Hier }).getValue()
      ) as Hier;
      return [...value.positions.map((p) => p.z), ...value.holes[0].positions.map((p) => p.z)];
    };
    // Base 5 at zoom 16, holes included.
    assert.deepEqual(heights(), [105, 105, 105]);
    // Base 8 at zoom 17.5: offset from the loaded 100 m, not stacked on 105.
    zoom = 17.5;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.deepEqual(heights(), [108, 108, 108]);
    // Base back to 0: the loaded vertices are restored.
    zoom = 14;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.deepEqual(heights(), [100, 100, 100]);
  });

  it("evaluates zoom-dependent extrusion heights at the fractional camera zoom (#3346)", async () => {
    let zoom = 5.25;
    const sync = newSync(f, () => zoom);
    const ramp = '["interpolate", ["linear"], ["zoom"], 0, 10, 10, 30]';
    sync.sync([
      mkLayer({
        id: "ramp",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 0],
                  ],
                ],
              },
            },
          ],
        },
        style: {
          extrusionEnabled: true,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: ramp,
        },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{ polygon?: { extrudedHeight?: { value: number } } }>;
      };
    };
    const polygon = () => ds.entities.values.find((e) => e.polygon)?.polygon;
    // Not floored to zoom 5 (20 m), nor evaluated at zoom 0 (10 m).
    assert.equal(polygon()?.extrudedHeight?.value, 20.5);

    // Mid-flight `changed` events leave the extrusion alone: each changed
    // height rebuilds the polygon, so it waits for the camera to settle.
    zoom = 5.75;
    const written = polygon()?.extrudedHeight;
    for (const listener of [...f.calls.changedListeners]) listener();
    assert.equal(polygon()?.extrudedHeight, written);

    // The camera settles at the new zoom: the moveEnd listener re-runs it.
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.equal(polygon()?.extrudedHeight?.value, 21.5);
    assert.notEqual(polygon()?.extrudedHeight, written);

    // Settling again at the same zoom writes nothing.
    const settled = polygon()?.extrudedHeight;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.equal(polygon()?.extrudedHeight, settled);
  });

  it("keeps a selected polygon's highlight through a zoom extrusion pass (#3346)", async () => {
    let zoom = 14.2;
    const sync = newSync(f, () => zoom);
    sync.sync([
      mkLayer({
        id: "sel",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              id: "b1",
              properties: {},
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 0],
                  ],
                ],
              },
            },
          ],
        },
        style: {
          extrusionEnabled: true,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: '["step", ["zoom"], 0, 15, 40]',
          extrusionColorExpression: '["step", ["zoom"], "#ff0000", 15, "#00ff00"]',
        },
      }),
    ]);
    await f.flush();
    type Poly = {
      extrudedHeight?: { value: number };
      material?: { color?: { css?: string } };
    };
    const ds = f.calls.dataSourcesAdded[0] as { entities: { values: Array<{ polygon?: Poly }> } };
    const polygon = () => ds.entities.values.find((e) => e.polygon)?.polygon;

    // Give the fake graphics the clone() the selection highlight uses.
    const withClone = (g: Record<string, unknown>): Record<string, unknown> =>
      Object.assign(g, { clone: () => withClone({ ...g }) });
    for (const entity of ds.entities.values as Array<Record<string, unknown>>) {
      for (const key of ["polygon", "polyline", "billboard", "point"]) {
        const graphics = entity[key] as Record<string, unknown> | undefined;
        if (graphics) withClone(graphics);
      }
    }

    sync.highlight("sel", ["b1"]);
    assert.equal(polygon()?.material?.color?.css, "#facc15");

    // Crossing the stop while selected: the new height shows, and the
    // highlight stays on instead of being replaced by the expression colour.
    zoom = 15.5;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.equal(polygon()?.extrudedHeight?.value, 40);
    assert.equal(polygon()?.material?.color?.css, "#facc15");

    // Deselecting restores the polygon the pass wrote, not the pre-zoom one.
    sync.highlight(undefined, []);
    assert.equal(polygon()?.extrudedHeight?.value, 40);
    assert.equal(polygon()?.material?.color?.css, "rgba(0,255,0,1)");
  });

  describe("zoom extrusion pass after a partial failure (#3346)", () => {
    const square = (k: number) => ({
      type: "Feature" as const,
      properties: { k },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    });
    type Poly = { extrudedHeight?: { value: number } };
    const heights = (ds: unknown) =>
      (ds as { entities: { values: Array<{ polygon?: Poly }> } }).entities.values
        .filter((e) => e.polygon)
        .map((e) => e.polygon?.extrudedHeight?.value);
    /** Make `new ConstantProperty(value)` throw for values `failOn` accepts. */
    const failConstantProperty = (failOn: (value: unknown) => boolean) => {
      f.Cesium.ConstantProperty = class {
        constructor(public value: unknown) {
          if (failOn(value)) throw new Error("write failed");
        }
      };
    };
    const quietly = (run: () => void) => {
      const warn = console.warn;
      console.warn = () => {};
      try {
        run();
      } finally {
        console.warn = warn;
      }
    };
    const settle = () => {
      for (const listener of [...f.calls.moveEndListeners]) listener();
    };

    it("reconciles an entity that updated before a later one threw", async () => {
      let zoom = 14;
      const sync = newSync(f, () => zoom);
      sync.sync([
        mkLayer({
          id: "partial-layer",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [square(1), square(2)] },
          style: {
            extrusionEnabled: true,
            extrusionAdvancedStyleEnabled: true,
            extrusionHeightExpression: '["*", ["get", "k"], ["zoom"]]',
          },
        }),
      ]);
      await f.flush();
      const ds = f.calls.dataSourcesAdded[0];
      assert.deepEqual(heights(ds), [14, 28]);

      // At zoom 15 the first polygon takes 15 m, then the second's write throws.
      failConstantProperty((value) => value === 30);
      zoom = 15;
      quietly(settle);
      assert.deepEqual(heights(ds), [15, 28]);

      // Back at zoom 14 the layer is not skipped as already done at 14.
      failConstantProperty(() => false);
      zoom = 14;
      settle();
      assert.deepEqual(heights(ds), [14, 28]);
    });

    it("rewrites an entity whose write threw after its roof was set", async () => {
      let zoom = 14;
      const sync = newSync(f, () => zoom);
      sync.sync([
        mkLayer({
          id: "partial-entity",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [square(1)] },
          style: {
            extrusionEnabled: true,
            extrusionAdvancedStyleEnabled: true,
            extrusionHeightExpression: '["zoom"]',
            extrusionBaseExpression: '["step", ["zoom"], 0, 15, 2]',
          },
        }),
      ]);
      await f.flush();
      const ds = f.calls.dataSourcesAdded[0];
      assert.deepEqual(heights(ds), [14]);

      // At zoom 15 the roof (15 m) is written, then the base (2 m) write throws.
      failConstantProperty((value) => value === 2);
      zoom = 15;
      quietly(settle);
      assert.deepEqual(heights(ds), [15]);

      // Back at zoom 14 its old record no longer matches, so the roof returns to 14 m.
      failConstantProperty(() => false);
      zoom = 14;
      settle();
      assert.deepEqual(heights(ds), [14]);
    });
  });

  it("does not rebuild a step-zoom extrusion until the zoom crosses a stop (#3346)", async () => {
    let zoom = 14.2;
    const sync = newSync(f, () => zoom);
    sync.sync([
      mkLayer({
        id: "step",
        type: "geojson",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 0],
                  ],
                ],
              },
            },
          ],
        },
        style: {
          extrusionEnabled: true,
          extrusionAdvancedStyleEnabled: true,
          extrusionHeightExpression: '["step", ["zoom"], 0, 15, 40]',
        },
      }),
    ]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{ polygon?: { extrudedHeight?: { value: number } } }>;
      };
    };
    const polygon = () => ds.entities.values.find((e) => e.polygon)?.polygon;
    assert.equal(polygon()?.extrudedHeight?.value, 0);
    const first = polygon()?.extrudedHeight;
    zoom = 14.8;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.equal(polygon()?.extrudedHeight, first);
    zoom = 15.1;
    for (const listener of [...f.calls.moveEndListeners]) listener();
    assert.equal(polygon()?.extrudedHeight?.value, 40);
  });

  it("re-alphas an expression-coloured extrusion through the material's colour Property", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "buildings-expr-opacity",
      type: "geojson",
      opacity: 1,
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { type: "commercial" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
      style: {
        extrusionEnabled: true,
        extrusionAdvancedStyleEnabled: true,
        extrusionColorExpression:
          '["case", ["==", ["get", "type"], "commercial"], "#0000ff", "#00ff00"]',
      },
    });
    sync.sync([layer]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: {
        values: Array<{ polygon?: { material: { color: { css: string; alpha: number } } } }>;
      };
    };
    const entity = ds.entities.values.find((e) => e.polygon) as (typeof ds.entities.values)[number];
    const baked = entity.polygon!.material.color;
    assert.equal(baked.css, "rgba(0,0,255,1)");
    assert.equal(baked.alpha, 0.8);

    // Real Cesium wraps the colour handed to ColorMaterialProperty in a
    // ConstantProperty; an opacity change must resolve it rather than find no
    // withAlpha on the Property and leave the extrusion untouched.
    entity.polygon!.material = {
      color: { getValue: () => f.Cesium.Color.fromCssColorString(baked.css) },
    } as never;
    sync.sync([{ ...layer, opacity: 0.5 }]);
    const restyled = entity.polygon!.material.color;
    assert.equal(restyled.css, "rgba(0,0,255,1)");
    assert.ok(Math.abs(restyled.alpha - 0.4) < 1e-9);
  });

  it("applies timeFilter to hide non-matching GeoJSON entities and preserves matching ones", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "points",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "1",
            properties: { timestamp: 100 },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            id: "2",
            properties: { timestamp: 200 },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
          {
            type: "Feature",
            id: "3",
            properties: { timestamp: 300 },
            geometry: { type: "Point", coordinates: [2, 2] },
          },
        ],
      },
      timeFilter: [">=", ["get", "timestamp"], 200],
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ properties: Record<string, unknown>; show: boolean }> };
    };
    assert.ok(ds, "dataSource should be added");
    assert.equal(ds.entities.values.length, 3);
    assert.equal(ds.entities.values[0].show, false);
    assert.equal(ds.entities.values[1].show, true);
    assert.equal(ds.entities.values[2].show, true);

    // Narrowing further
    sync.sync([{ ...layer, timeFilter: [">=", ["get", "timestamp"], 300] }]);
    assert.equal(ds.entities.values[0].show, false);
    assert.equal(ds.entities.values[1].show, false);
    assert.equal(ds.entities.values[2].show, true);

    // Clearing the filter restores all entities
    sync.sync([{ ...layer, timeFilter: undefined }]);
    assert.equal(ds.entities.values[0].show, true);
    assert.equal(ds.entities.values[1].show, true);
    assert.equal(ds.entities.values[2].show, true);
  });

  it("applies quickFilters and embedFilter together", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "filtered",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "a",
            properties: { category: "A", score: 25 },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            id: "b",
            properties: { category: "B", score: 25 },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
          {
            type: "Feature",
            id: "c",
            properties: { category: "A", score: 5 },
            geometry: { type: "Point", coordinates: [2, 2] },
          },
          {
            type: "Feature",
            id: "d",
            properties: { category: "B", score: 5 },
            geometry: { type: "Point", coordinates: [3, 3] },
          },
        ],
      },
      embedFilter: [">=", ["get", "score"], 10],
      quickFilters: [
        {
          id: "q1",
          kind: "categorical",
          field: "category",
          values: ["A"],
        },
      ],
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ show: boolean }> };
    };
    // Feature 'a': category A, score >= 10 -> passes both
    assert.equal(ds.entities.values[0].show, true);
    // Feature 'b': category B, score >= 10 -> fails quickFilter
    assert.equal(ds.entities.values[1].show, false);
    // Feature 'c': category A, score < 10 -> fails embedFilter
    assert.equal(ds.entities.values[2].show, false);
    // Feature 'd': category B, score < 10 -> fails both
    assert.equal(ds.entities.values[3].show, false);
  });

  it("applies a persistent expression filter to GeoJSON entities", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "definition-query",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { status: "open" },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            properties: { status: "closed" },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
      filterExpression: ["==", ["get", "status"], "open"],
    });

    sync.sync([layer]);
    await f.flush();

    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: Array<{ show: boolean }> };
    };
    assert.equal(ds.entities.values[0].show, true);
    assert.equal(ds.entities.values[1].show, false);
  });

  it("synchronizes viewer clock currentTime when a layer carries a timeFilter date", async () => {
    const sync = newSync(f);
    const dateMs = new Date("2026-06-15T12:00:00Z").getTime();
    const layer = mkLayer({
      id: "temporal",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      },
      timeFilter: [">=", ["get", "time"], dateMs],
    });

    sync.sync([layer]);
    await f.flush();

    const clockTime = f.viewer.clock.currentTime as unknown as {
      date: Date;
      isJulianDate: boolean;
    };
    assert.ok(clockTime, "clock should receive currentTime");
    assert.equal(clockTime.date.getTime(), dateMs);
  });

  it("fades layers via setStoryLayerOpacity and restores them via restoreStoryLayerStyles", async () => {
    const sync = newSync(f);
    const geoLayer = mkLayer({
      id: "geo",
      type: "geojson",
      opacity: 0.8,
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      },
    });
    const imgLayer = mkLayer({
      id: "img",
      type: "xyz",
      opacity: 0.7,
      source: { tiles: ["https://tiles/{z}/{x}/{y}"] },
    });

    sync.sync([geoLayer, imgLayer]);
    await f.flush();

    const imgHandle = f.calls.imageryAdded[0] as { alpha: number };
    assert.equal(imgHandle.alpha, 0.7);

    // Apply temporary story opacity
    sync.setStoryLayerOpacity("img", 0.2);
    assert.equal(imgHandle.alpha, 0.2);

    sync.setStoryLayerOpacity("geo", 0.1);
    // Stored layer opacity must NOT be mutated
    assert.equal(geoLayer.opacity, 0.8);

    // Restore original styles
    sync.restoreStoryLayerStyles();
    assert.equal(imgHandle.alpha, 0.7);
  });

  it("preserves active story opacity override across sync until restored", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "img",
      type: "xyz",
      opacity: 0.8,
      source: { tiles: ["https://tiles/{z}/{x}/{y}"] },
    });
    sync.sync([layer]);
    await f.flush();

    const imgHandle = f.calls.imageryAdded[0] as { alpha: number };
    assert.equal(imgHandle.alpha, 0.8);

    // Override opacity during story playback
    sync.setStoryLayerOpacity("img", 0.25);
    assert.equal(imgHandle.alpha, 0.25);

    // Later sync pass with unmodified layer state preserves the active override
    sync.sync([layer]);
    assert.equal(imgHandle.alpha, 0.25);

    // Restoring reverts to persistent layer opacity
    sync.restoreStoryLayerStyles();
    assert.equal(imgHandle.alpha, 0.8);
  });

  it("re-evaluates a zoom-dependent filter when the camera crosses an integer zoom", async () => {
    let zoom = 5.4;
    const sync = newSync(f, () => zoom);
    const layer = mkLayer({
      id: "zoomed",
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 1] } },
        ],
      },
      embedFilter: [">=", ["zoom"], 10],
    });
    sync.sync([layer]);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as { entities: { values: Array<{ show: boolean }> } };
    // Evaluated at the camera's zoom, not at zoom 0.
    assert.equal(ds.entities.values[0].show, false);
    assert.equal(ds.entities.values[1].show, false);
    assert.ok(f.calls.cameraListeners.length > 0, "a zoom filter installs camera listeners");

    // Camera settles above the threshold: the filter re-runs on the move event.
    zoom = 12.2;
    for (const fn of [...f.calls.cameraListeners]) fn();
    assert.equal(ds.entities.values[0].show, true);
    assert.equal(ds.entities.values[1].show, true);

    // Clearing the zoom operand drops the listeners again.
    sync.sync([{ ...layer, embedFilter: undefined }]);
    assert.equal(f.calls.cameraListeners.length, 0);
    assert.equal(ds.entities.values[0].show, true);
  });

  it("keeps a story opacity set before the layer's async create resolves", async () => {
    const sync = newSync(f);
    const layer = mkLayer({
      id: "geo",
      type: "geojson",
      opacity: 0.8,
      style: { fillOpacity: 0.5 },
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      },
    });
    sync.sync([layer]);
    // The GeoJsonDataSource is still loading (no handle yet) when the story fires.
    sync.setStoryLayerOpacity("geo", 0.1);
    await f.flush();
    const ds = f.calls.dataSourcesAdded[0] as {
      entities: { values: [{ polygon: { material: { color: { alpha: number } } } }] };
    };
    // fill = 0.5 fill opacity × 0.1 story opacity, not × 0.8 layer opacity.
    assert.ok(Math.abs(ds.entities.values[0].polygon.material.color.alpha - 0.05) < 1e-9);
    assert.equal(layer.opacity, 0.8);

    sync.restoreStoryLayerStyles();
    assert.ok(Math.abs(ds.entities.values[0].polygon.material.color.alpha - 0.4) < 1e-9);
  });

  it("suspends entity events and styles entities before adding GeoJsonDataSource to viewer", async () => {
    const sync = newSync(f);
    let eventsSuspendedAtAdd = false;
    let materialStyledAtAdd = false;
    const originalAdd = f.viewer.dataSources.add;
    f.viewer.dataSources.add = (ds: unknown) => {
      eventsSuspendedAtAdd = f.calls.suspendEventsCount > 0;
      const entities = (
        ds as { entities?: { values?: Array<{ polygon?: { material?: unknown } }> } }
      )?.entities;
      materialStyledAtAdd = Boolean(entities?.values?.[0]?.polygon?.material);
      return originalAdd(ds);
    };

    const layer = mkLayer({
      id: "poly-layer",
      type: "geojson",
      opacity: 1,
      style: { fillColor: "#ff0000", fillOpacity: 0.5 },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: {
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
            },
          },
        ],
      },
    });

    sync.sync([layer]);
    await f.flush();

    assert.equal(eventsSuspendedAtAdd, true, "events must be suspended before adding dataSource");
    assert.equal(materialStyledAtAdd, true, "entities must be styled before adding dataSource");
    assert.ok(f.calls.resumeEventsCount >= f.calls.suspendEventsCount, "events must be resumed");
  });

  it("reports pending in getRenderStatus when polygon entities report BoundingSphereState.PENDING", async () => {
    const sync = newSync(f);
    let sphereState = f.Cesium.BoundingSphereState.PENDING;
    f.viewer.dataSourceDisplay.getBoundingSphere = () => sphereState;

    const layer = mkLayer({
      id: "pending-polys",
      name: "Countries",
      type: "geojson",
      visible: true,
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { name: "Country" },
            geometry: {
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
            },
          },
        ],
      },
    });

    sync.sync([layer]);
    await f.flush();

    // While entity bounding sphere is PENDING, getRenderStatus reports the layer as pending
    const pendingStatus = sync.getRenderStatus();
    assert.deepEqual(pendingStatus.pending, ["Countries"]);

    // When entity reaches DONE, getRenderStatus reports settled
    sphereState = f.Cesium.BoundingSphereState.DONE;
    const settledStatus = sync.getRenderStatus();
    assert.deepEqual(settledStatus.pending, []);
  });

  it("reports pending until the data source has actually joined the scene", async () => {
    const sync = newSync(f);
    // `getBoundingSphere` answers DONE throughout: the only thing keeping the
    // layer pending is that `viewer.dataSources.add` has not resolved yet.
    f.viewer.dataSourceDisplay.getBoundingSphere = () => f.Cesium.BoundingSphereState.DONE;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalAdd = f.viewer.dataSources.add;
    f.viewer.dataSources.add = async (ds: unknown) => {
      await gate;
      return originalAdd(ds);
    };

    sync.sync([mkPolygonLayer("late-add", "Countries")]);
    await f.flush();
    assert.deepEqual(
      sync.getRenderStatus().pending,
      ["Countries"],
      "a data source outside viewer.dataSources cannot be reported as settled",
    );

    release();
    await f.flush();
    assert.deepEqual(sync.getRenderStatus().pending, []);
  });

  it("resumes entity events when the GeoJSON build throws", async () => {
    const sync = newSync(f);
    const originalFromCss = f.Cesium.Color.fromCssColorString;
    f.Cesium.Color.fromCssColorString = (css: string) => {
      if (css === "#boom") throw new Error("bad colour");
      return originalFromCss(css);
    };

    const layer = mkPolygonLayer("throwing", "Broken");
    sync.sync([
      { ...layer, style: { ...layer.style, extrusionEnabled: true, extrusionColor: "#boom" } },
    ]);
    await f.flush();

    assert.ok(f.calls.suspendEventsCount > 0, "the build must have suspended events");
    assert.equal(
      f.calls.resumeEventsCount,
      f.calls.suspendEventsCount,
      "a throw must not leave the entity collection suspended",
    );
    assert.equal(sync.getRenderStatus().errors.length, 1);
  });
});
