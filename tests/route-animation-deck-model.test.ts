import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";
import { AnimationClipController } from "@luma.gl/engine";
import {
  DEFAULT_ROUTE_ANIMATION_SETTINGS,
  closeRouteAnimationPanel,
  openRouteAnimationPanel,
  restoreRouteAnimation,
  setRouteAnimationElevation,
  setRouteAnimationRoute,
  setRouteAnimationSettings,
} from "../packages/plugins/src/plugins/maplibre-route-animation";
import { buildRouteModelDeckLayer } from "../packages/plugins/src/plugins/route-animation-deck-model";
import {
  getAircraftDeckMesh,
  getAircraftHeightUnits,
} from "../packages/plugins/src/plugins/route-aircraft-meshes";
import {
  forgetAircraftModels,
  registerAircraftModel,
} from "../packages/plugins/src/plugins/route-aircraft-models";
import {
  AIRCRAFT_BASE_LENGTH_M,
  ROUTE_MODEL_MIN_PIXELS,
  routeModelTransformMatrix,
} from "../packages/plugins/src/plugins/route-animation-model";
import type { LngLat } from "../packages/plugins/src/plugins/route-animation-geometry";
import type { GeoLibreAppAPI, GeoLibreDeckGL } from "../packages/plugins/src/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Props = Record<string, any>;

interface FakeLayer {
  /** luma.gl models: none until deck.gl has taken the layer into use and loaded its file. */
  models: { pipeline: { linkStatus: string } }[];
}

/** A deck.gl stand-in whose layer classes just record the props they were built with. */
function createFakeDeck() {
  const built: { type: string; props: Props; layer: FakeLayer }[] = [];
  const make = (type: string) =>
    class implements FakeLayer {
      readonly id: string;
      readonly props: Props;
      readonly models: FakeLayer["models"] = [];
      constructor(props: Props) {
        this.id = props.id;
        this.props = props;
        built.push({ type, props, layer: this });
      }
      getModels() {
        return this.models;
      }
    };
  const deck = {
    layers: { PathLayer: make("PathLayer"), IconLayer: make("IconLayer") },
    meshLayers: {
      SimpleMeshLayer: make("SimpleMeshLayer"),
      ScenegraphLayer: make("ScenegraphLayer"),
    },
  } as unknown as GeoLibreDeckGL;
  return { deck, built };
}

const attitude = { heading: 90, pitch: 5, roll: -10 };
const baseOptions = {
  id: "route-anim-model",
  position: [1, 2, 300] as [number, number, number],
  attitude,
  headingOffset: 0,
  color: "#ff0000",
  modelScale: 1,
  zoom: 20,
  latitude: 0,
};

/** The layer shows its glTF animations at `seconds`, whatever deck.gl's own clock says. */
function assertAnimatedTo(props: Props, seconds: number) {
  let shown = Number.NaN;
  class Clip extends AnimationClipController {
    applyTime(time: number) {
      shown = time;
    }
  }
  const clip = Object.assign(new Clip(), props._animations["*"]);
  for (const clockMs of [0, 1234, 3_600_000]) {
    clip.setTime(clockMs);
    assert.ok(Math.abs(shown - seconds) < 1e-6, `${shown} s at ${clockMs} ms on the clock`);
  }
}

describe("buildRouteModelDeckLayer", () => {
  it("builds a SimpleMeshLayer with the cached built-in mesh and the marker colour", () => {
    const { deck, built } = createFakeDeck();
    buildRouteModelDeckLayer(deck, { ...baseOptions, model: { kind: "plane" } });
    assert.equal(built.length, 1);
    assert.equal(built[0].type, "SimpleMeshLayer");
    const p = built[0].props;
    assert.equal(p.mesh, getAircraftDeckMesh("plane"));
    assert.deepEqual(p.getColor, [255, 0, 0, 255]);
    assert.deepEqual(p.data[0].position, [1, 2, 300]);
    assert.deepEqual(p.getPosition(p.data[0]), [1, 2, 300]);
    assert.deepEqual(p.getTransformMatrix, routeModelTransformMatrix(attitude, 0));
    assert.equal(p.sizeScale, AIRCRAFT_BASE_LENGTH_M.plane);
  });

  it("draws the detailed model once it is loaded, with its rotors turning only in flight", () => {
    const { deck, built } = createFakeDeck();
    const options = { ...baseOptions, model: { kind: "plane" as const }, modelUrl: "blob:plane" };
    buildRouteModelDeckLayer(deck, { ...options, animationSeconds: 2.5 });
    buildRouteModelDeckLayer(deck, options);
    assert.equal(built[0].type, "ScenegraphLayer");
    const p = built[0].props;
    assert.equal(p.scenegraph, "blob:plane");
    assert.notEqual(p.id, baseOptions.id, "deck.gl must not match it with the mesh layer");
    assert.equal(p.sizeScale, AIRCRAFT_BASE_LENGTH_M.plane);
    assert.deepEqual(p.getTransformMatrix, routeModelTransformMatrix(attitude, 0));
    assertAnimatedTo(p, 2.5);
    assert.equal(built[1].props._animations, undefined);
    assert.equal(built[1].props.id, p.id);
  });

  it("plays the animations of a custom model in flight", () => {
    const { deck, built } = createFakeDeck();
    const model = { kind: "custom" as const, url: "https://example.com/a.glb" };
    buildRouteModelDeckLayer(deck, { ...baseOptions, model, animationSeconds: 0.75 });
    assertAnimatedTo(built[0].props, 0.75);
  });

  it("scales a built-in mesh by the real size and the scale slider", () => {
    const { deck, built } = createFakeDeck();
    buildRouteModelDeckLayer(deck, {
      ...baseOptions,
      model: { kind: "helicopter" },
      modelScale: 3,
    });
    assert.equal(built[0].props.sizeScale, 36);
  });

  it("grows a built-in mesh to the minimum pixel size when zoomed out", () => {
    const { deck, built } = createFakeDeck();
    buildRouteModelDeckLayer(deck, { ...baseOptions, model: { kind: "drone" }, zoom: 8 });
    const metersPerPixel = 78271.51696 / 2 ** 8;
    assert.ok(Math.abs(built[0].props.sizeScale - ROUTE_MODEL_MIN_PIXELS * metersPerPixel) < 1e-6);
    assert.ok(built[0].props.sizeScale > AIRCRAFT_BASE_LENGTH_M.drone);
  });

  it("applies the heading offset only to resolved custom models, not built-ins", () => {
    const { deck, built } = createFakeDeck();
    buildRouteModelDeckLayer(deck, {
      ...baseOptions,
      model: { kind: "custom", url: "https://example.com/plane.glb" },
      headingOffset: 180,
    });
    assert.deepEqual(built[0].props.getTransformMatrix, routeModelTransformMatrix(attitude, 180));

    built.length = 0;
    buildRouteModelDeckLayer(deck, {
      ...baseOptions,
      model: { kind: "drone" },
      headingOffset: 180,
    });
    assert.deepEqual(
      built[0].props.getTransformMatrix,
      routeModelTransformMatrix(attitude, 0),
      "built-in aircraft ignores custom heading offset",
    );
  });

  it("builds a ScenegraphLayer for a custom model, keeping the scale as metres", () => {
    const { deck, built } = createFakeDeck();
    const url = "https://example.com/plane.glb";
    const onError = () => true;
    buildRouteModelDeckLayer(deck, {
      ...baseOptions,
      model: { kind: "custom", url },
      modelScale: 4,
      onError,
    });
    assert.equal(built[0].type, "ScenegraphLayer");
    const p = built[0].props;
    assert.equal(p.scenegraph, url);
    assert.equal(p.sizeScale, 4);
    assert.ok(!p.sizeMinPixels, "a custom model is not floored per unit");
    assert.equal(p._lighting, "pbr");
    assert.equal(p.onError, onError);
    assert.deepEqual(p.getTransformMatrix, routeModelTransformMatrix(attitude, 0));
  });
});

describe("custom models on deck.gl are never inflated", () => {
  it("leaves a 3000-unit model scaled down by the slider at the size the slider asks", () => {
    const { deck, built } = createFakeDeck();
    buildRouteModelDeckLayer(deck, {
      ...baseOptions,
      model: { kind: "custom", url: "https://example.com/huge.glb" },
      modelScale: 0.01,
      zoom: 3,
    });
    const p = built[0].props;
    assert.equal(p.sizeScale, 0.01);
    // A per-unit pixel floor would make 3000 units far larger than 30 m.
    assert.ok(!p.sizeMinPixels, `unexpected floor ${p.sizeMinPixels}`);
  });
});

describe("route animation deck model wiring", () => {
  const ROUTE: LngLat[] = [
    [0, 0],
    [1, 0],
    [1, 1],
  ];

  function createMap(queryTerrainElevation?: (coord: LngLat) => number | null) {
    const handlers = new Map<string, Set<(e?: unknown) => void>>();
    return {
      queryTerrainElevation,
      handlers,
      terrainSource: undefined as string | undefined,
      getTerrain() {
        return this.terrainSource ? { source: this.terrainSource } : null;
      },
      on: (type: string, fn: (e?: unknown) => void) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)?.add(fn);
      },
      off: (type: string, fn: (e?: unknown) => void) => {
        handlers.get(type)?.delete(fn);
      },
      emit: (type: string, e?: unknown) => {
        for (const fn of [...(handlers.get(type) ?? [])]) fn(e);
      },
      isStyleLoaded: () => false,
      getSource: () => undefined,
      getLayer: () => undefined,
      hasImage: () => false,
      removeSource: () => {},
      removeLayer: () => {},
      removeImage: () => {},
      setLayoutProperty: () => {},
      getZoom: () => 20,
      getBearing: () => 0,
      jumpTo: () => {},
    };
  }

  let app: GeoLibreAppAPI | null = null;
  afterEach(() => {
    if (app) {
      closeRouteAnimationPanel(app);
      restoreRouteAnimation(app, undefined);
      setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS });
    }
    app = null;
  });

  // The plugin keeps the first deck.gl bundle it resolves for the whole process,
  // so every wiring test shares one stand-in.
  const sharedFake = createFakeDeck();

  async function openWithDeck(map: ReturnType<typeof createMap>, deckCalls: { n: number }) {
    const fake = sharedFake;
    app = {
      getMap: () => map,
      getMapboxMap: () => null,
      getDeckGL: async () => {
        deckCalls.n += 1;
        return fake.deck;
      },
    } as unknown as GeoLibreAppAPI;
    restoreRouteAnimation(app, undefined);
    setRouteAnimationRoute(ROUTE, []);
    setRouteAnimationElevation({ active: false, verticalScale: 1, offset: 0 });
    openRouteAnimationPanel(app);
    // Let the deck bundle resolve (the shared overlay then fails on the mock app).
    await new Promise((resolve) => setTimeout(resolve, 0));
    return fake;
  }

  it("draws the chosen built-in aircraft on a flat route, and nothing for other styles", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const fake = await openWithDeck(createMap(), { n: 0 });
      // The shared overlay failed on the mock app; the engine redraws on settings changes.
      fake.built.length = 0;
      setRouteAnimationSettings({ markerStyle: "model", aircraft: "helicopter", progress: 0.25 });
      const layers = fake.built.filter((b) => b.type === "SimpleMeshLayer");
      assert.ok(layers.length >= 1, "a SimpleMeshLayer was built on the flat route");
      assert.equal(layers.at(-1)?.props.mesh, getAircraftDeckMesh("helicopter"));
      assert.equal(fake.built.filter((b) => b.type === "ScenegraphLayer").length, 0);

      // m4: with the arrow marker the model layer is not built at all.
      fake.built.length = 0;
      setRouteAnimationSettings({ markerStyle: "arrow", progress: 0.3 });
      setRouteAnimationSettings({ progress: 0.35 });
      assert.equal(
        fake.built.filter((b) => b.type === "SimpleMeshLayer" || b.type === "ScenegraphLayer")
          .length,
        0,
      );
    } finally {
      warn.mock.restore();
    }
  });

  it("redraws with the detailed model as soon as it has loaded", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const fake = await openWithDeck(createMap(), { n: 0 });
      setRouteAnimationSettings({ markerStyle: "model", aircraft: "plane", progress: 0.25 });
      fake.built.length = 0;
      const file = "../packages/plugins/src/plugins/aircraft-models/plane.glb";
      registerAircraftModel("plane", readFileSync(new URL(file, import.meta.url)));
      const drawn = fake.built.at(-1);
      assert.equal(drawn?.type, "ScenegraphLayer");
      assert.match(drawn.props.scenegraph, /^blob:/);
      assert.equal(drawn.props._animations, undefined, "the rotors stand still while paused");
    } finally {
      forgetAircraftModels();
      warn.mock.restore();
    }
  });

  it("keeps the generated mesh until deck.gl can draw the detailed model", async () => {
    const warn = mock.method(console, "warn", () => {});
    const frames: (() => void)[] = [];
    const realWindow = globalThis.window;
    globalThis.window = {
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
      cancelAnimationFrame: () => {},
    } as never;
    try {
      const fake = await openWithDeck(createMap(), { n: 0 });
      const types = () => fake.built.splice(0).map((b) => b.type);
      setRouteAnimationSettings({ markerStyle: "model", aircraft: "plane", progress: 0.25 });
      types();
      const file = "../packages/plugins/src/plugins/aircraft-models/plane.glb";
      registerAircraftModel("plane", readFileSync(new URL(file, import.meta.url)));
      const { layer, props } = fake.built.find((b) => b.type === "ScenegraphLayer")!;
      assert.deepEqual(types(), ["SimpleMeshLayer", "ScenegraphLayer"], "the file is loading");

      // The marker is paused, so nothing else redraws the map.
      layer.models.push({ pipeline: { linkStatus: "pending" } });
      props.onFirstDraw();
      frames.shift()!();
      assert.deepEqual(types(), ["SimpleMeshLayer", "ScenegraphLayer"], "the shaders are linking");
      layer.models[0].pipeline.linkStatus = "error";
      frames.shift()!();
      assert.deepEqual(types(), ["SimpleMeshLayer", "ScenegraphLayer"], "the shaders failed");
      layer.models[0].pipeline.linkStatus = "pending";
      props.onFirstDraw();
      layer.models[0].pipeline.linkStatus = "success";
      frames.shift()!();
      assert.deepEqual(types(), ["ScenegraphLayer"]);
      assert.equal(frames.length, 0, "no more frames than needed");

      // Two draws before deck.gl updates: the layer of the first has no models yet.
      setRouteAnimationSettings({ progress: 0.3 });
      setRouteAnimationSettings({ progress: 0.35 });
      assert.deepEqual([...new Set(types())], ["ScenegraphLayer"], "the mesh does not come back");

      // deck.gl keeps the old colour until the new one has loaded.
      setRouteAnimationSettings({ color: "#00ff00" });
      assert.deepEqual([...new Set(types())], ["ScenegraphLayer"]);

      // Another aircraft whose file is not there yet: deck.gl drops the layer and its models.
      setRouteAnimationSettings({ aircraft: "drone" });
      assert.deepEqual([...new Set(types())], ["SimpleMeshLayer"]);
      layer.models.length = 0;
      setRouteAnimationSettings({ aircraft: "plane" });
      assert.deepEqual(types().slice(0, 2), ["SimpleMeshLayer", "ScenegraphLayer"]);
    } finally {
      globalThis.window = realWindow;
      forgetAircraftModels();
      warn.mock.restore();
    }
  });

  it("does not ask for the deck bundle again per frame and skips it for non-model markers", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const calls = { n: 0 };
      await openWithDeck(createMap(), calls);
      const after = calls.n;
      for (let i = 0; i < 5; i++) setRouteAnimationSettings({ progress: 0.1 * i + 0.05 });
      assert.equal(calls.n, after);
    } finally {
      warn.mock.restore();
    }
  });

  it("falls back to the drone once when the custom layer reports a load error", async () => {
    const warnings: unknown[][] = [];
    const warn = mock.method(console, "warn", (...args: unknown[]) => {
      warnings.push(args);
    });
    try {
      const fake = await openWithDeck(createMap(), { n: 0 });
      fake.built.length = 0;
      setRouteAnimationSettings({
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: "https://example.com/missing.glb",
        progress: 0.25,
      });
      const custom = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1);
      assert.ok(custom, "the custom layer was built");
      assert.ok(
        custom.props.id.startsWith("route-anim-model-custom-"),
        `expected per-URL custom layer id, got ${custom.props.id}`,
      );
      const before = warnings.length;

      fake.built.length = 0;
      assert.equal(custom.props.onError(new Error("404")), true);
      const redraw = fake.built.filter((b) => b.type !== "PathLayer").at(-1);
      assert.equal(redraw?.type, "SimpleMeshLayer");
      assert.equal(redraw?.props.id, "route-anim-model-builtin");
      assert.equal(redraw?.props.mesh, getAircraftDeckMesh("drone"));
      assert.equal(warnings.length - before, 1, "one warning");

      // The same URL failing again does not warn or redraw a custom layer.
      fake.built.length = 0;
      custom.props.onError(new Error("404"));
      assert.equal(warnings.length - before, 1, "no second warning");
      assert.equal(fake.built.filter((b) => b.type === "ScenegraphLayer").length, 0);
      setRouteAnimationSettings({ progress: 0.3 });
      assert.equal(fake.built.filter((b) => b.type === "ScenegraphLayer").length, 0);
    } finally {
      warn.mock.restore();
    }
  });

  it("lifts the model by the terrain height on a flat route, and by half its height (I2)", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const fake = await openWithDeck(
        createMap(() => 500),
        { n: 0 },
      );
      fake.built.length = 0;
      setRouteAnimationSettings({ markerStyle: "model", aircraft: "plane", progress: 0.25 });
      const z = fake.built.filter((b) => b.type === "SimpleMeshLayer").at(-1)?.props.data[0]
        .position[2];
      // Plane at zoom 20 is drawn at its real 8.3 m, so half its height is on top of the 500 m.
      const half = (getAircraftHeightUnits("plane") * AIRCRAFT_BASE_LENGTH_M.plane) / 2;
      assert.ok(Math.abs(z - (500 + half)) < 1e-6, `z ${z} expected ${500 + half}`);

      // A custom model has no known extent: it sits at the terrain height itself.
      fake.built.length = 0;
      setRouteAnimationSettings({
        aircraft: "custom",
        modelUrl: "https://example.com/a.glb",
        progress: 0.3,
      });
      const custom = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1);
      assert.equal(custom?.props.data[0].position[2], 500);
    } finally {
      warn.mock.restore();
    }
  });

  describe("terrain changes while paused", () => {
    const modelZ = (fake: ReturnType<typeof createFakeDeck>) =>
      fake.built.filter((b) => b.type === "SimpleMeshLayer").at(-1)?.props.data[0].position[2];

    async function openPausedModel(map: ReturnType<typeof createMap>) {
      const fake = await openWithDeck(map, { n: 0 });
      // The marker source exists, as on a real map, so handleStyleData stays a no-op.
      map.getSource = () => ({ setData: () => {} }) as never;
      setRouteAnimationSettings({
        markerStyle: "model",
        aircraft: "plane",
        playing: false,
        progress: 0.25,
      });
      fake.built.length = 0;
      return fake;
    }
    const half = () => (getAircraftHeightUnits("plane") * AIRCRAFT_BASE_LENGTH_M.plane) / 2;

    it("redraws on a terrain event without any zoom", async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        let height: number | null = null;
        const map = createMap(() => height);
        const fake = await openPausedModel(map);
        height = 500;
        map.terrainSource = "dem";
        map.emit("terrain");
        const z = modelZ(fake);
        assert.ok(Math.abs(z - (500 + half())) < 1e-6, `z ${z} expected ${500 + half()}`);
        height = null;
        map.terrainSource = undefined;
        map.emit("terrain");
        assert.ok(Math.abs(modelZ(fake) - half()) < 1e-6, "back to ground level");
      } finally {
        warn.mock.restore();
      }
    });

    it("redraws when the terrain source finishes loading, and ignores other sources", async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        let height: number | null = null;
        const map = createMap(() => height);
        map.terrainSource = "dem";
        const fake = await openPausedModel(map);
        height = 500;
        map.emit("sourcedata", { sourceId: "other", isSourceLoaded: true });
        map.emit("sourcedata", { sourceId: "dem", isSourceLoaded: false });
        assert.equal(fake.built.length, 0, "no redraw for other sources or a partial load");
        map.emit("sourcedata", { sourceId: "dem", isSourceLoaded: true });
        const z = modelZ(fake);
        assert.ok(Math.abs(z - (500 + half())) < 1e-6, `z ${z} expected ${500 + half()}`);
      } finally {
        warn.mock.restore();
      }
    });

    it("does not redraw a non-model marker", async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        const map = createMap(() => 500);
        map.terrainSource = "dem";
        const fake = await openPausedModel(map);
        setRouteAnimationSettings({ markerStyle: "arrow" });
        fake.built.length = 0;
        map.emit("terrain");
        map.emit("sourcedata", { sourceId: "dem", isSourceLoaded: true });
        assert.equal(fake.built.length, 0);
      } finally {
        warn.mock.restore();
      }
    });

    it("removes its listeners when the engine is destroyed", async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        const map = createMap(() => 500);
        map.terrainSource = "dem";
        const fake = await openPausedModel(map);
        assert.ok((map.handlers.get("terrain")?.size ?? 0) > 0, "terrain listener added");
        closeRouteAnimationPanel(app as GeoLibreAppAPI);
        restoreRouteAnimation(app as GeoLibreAppAPI, undefined);
        fake.built.length = 0;
        map.emit("terrain");
        map.emit("sourcedata", { sourceId: "dem", isSourceLoaded: true });
        assert.equal(map.handlers.get("terrain")?.size ?? 0, 0);
        assert.equal(fake.built.length, 0);
      } finally {
        warn.mock.restore();
      }
    });
  });

  it("stays at ground level when terrain is off or has not loaded yet (I2)", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      for (const query of [undefined, () => null]) {
        const fake = await openWithDeck(createMap(query), { n: 0 });
        fake.built.length = 0;
        setRouteAnimationSettings({
          markerStyle: "model",
          aircraft: "custom",
          modelUrl: "https://example.com/a.glb",
          progress: 0.25,
        });
        const layer = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1);
        assert.equal(layer?.props.data[0].position[2], 0);
        closeRouteAnimationPanel(app as GeoLibreAppAPI);
      }
    } finally {
      warn.mock.restore();
    }
  });

  it("forgets a failed model URL when modelUrl changes, so re-entering it retries (M12)", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const fake = await openWithDeck(createMap(), { n: 0 });
      const url = "https://example.com/retry.glb";
      setRouteAnimationSettings({
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: url,
        progress: 0.25,
      });
      const first = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1);
      first?.props.onError(new Error("404"));
      fake.built.length = 0;
      setRouteAnimationSettings({ progress: 0.26 });
      assert.equal(fake.built.filter((b) => b.type === "ScenegraphLayer").length, 0, "drone now");

      setRouteAnimationSettings({ modelUrl: "https://example.com/other.glb" });
      fake.built.length = 0;
      setRouteAnimationSettings({ modelUrl: url });
      assert.ok(
        fake.built.filter((b) => b.type === "ScenegraphLayer").length > 0,
        "the URL is tried again after it was edited away and back",
      );
    } finally {
      warn.mock.restore();
    }
  });

  it("gives SimpleMeshLayer normals under the attribute name deck.gl reads (V2)", () => {
    const { deck, built } = createFakeDeck();
    for (const kind of ["drone", "plane", "helicopter"] as const) {
      built.length = 0;
      buildRouteModelDeckLayer(deck, { ...baseOptions, model: { kind } });
      const mesh = built[0].props.mesh;
      // deck.gl 9.4.2 simple-mesh-layer reads attributes.NORMAL || attributes.normals.
      const normals = mesh.attributes.normals;
      assert.equal(normals.size, 3);
      assert.equal(normals.value.length, mesh.attributes.positions.value.length);
      assert.ok(
        normals.value.some((v: number) => v !== 0),
        "normals are not all zero",
      );
    }
  });

  it("passes per-vertex colors to SimpleMeshLayer so the marker colour multiplies them", () => {
    const { deck, built } = createFakeDeck();
    for (const kind of ["drone", "plane", "helicopter"] as const) {
      built.length = 0;
      buildRouteModelDeckLayer(deck, { ...baseOptions, model: { kind } });
      const mesh = built[0].props.mesh;
      assert.equal(mesh.attributes.colors.size, 3);
      assert.equal(mesh.attributes.colors.value.length, mesh.attributes.positions.value.length);
    }
  });

  it("assigns distinct stable deck.gl layer ids to different custom model URLs", async () => {
    const fake = await openWithDeck(createMap(), { n: 0 });
    setRouteAnimationSettings({
      markerStyle: "model",
      aircraft: "custom",
      modelUrl: "https://example.com/model-a.glb",
      progress: 0.25,
    });
    const firstA = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1)?.props.id;
    setRouteAnimationSettings({ progress: 0.3 });
    const secondA = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1)?.props.id;
    assert.equal(firstA, secondA, "same URL keeps a stable layer id across frames");

    setRouteAnimationSettings({ modelUrl: "https://example.com/model-b.glb" });
    const firstB = fake.built.filter((b) => b.type === "ScenegraphLayer").at(-1)?.props.id;
    assert.notEqual(firstA, firstB, "different custom URLs get distinct layer ids");
  });

  it("increases flat-route ground clearance when banking through a turn", async () => {
    const fake = await openWithDeck(createMap(), { n: 0 });
    setRouteAnimationSettings({
      markerStyle: "model",
      aircraft: "plane",
      modelScale: 1,
      modelBank: true,
      progress: 0.25,
    });
    const straightZ = fake.built.filter((b) => b.type === "SimpleMeshLayer").at(-1)?.props.data[0]
      .position[2];
    setRouteAnimationSettings({ progress: 0.5 });
    const cornerZ = fake.built.filter((b) => b.type === "SimpleMeshLayer").at(-1)?.props.data[0]
      .position[2];
    assert.ok(
      typeof straightZ === "number" && typeof cornerZ === "number" && cornerZ > straightZ,
      `expected corner lift (${cornerZ}) > straight lift (${straightZ})`,
    );
  });
});
