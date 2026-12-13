import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
// The repo root's copies, which deck.gl's Tile3DLayer uses too (checked below).
import { load } from "@loaders.gl/core";
import { Tileset3D } from "@loaders.gl/tiles";
import { WebMercatorViewport } from "@deck.gl/core";
import {
  applyThreeDTilesTilesetMemoryLimit,
  arcgisI3sSceneLayerName,
  buildArcgisI3sTilesDeckLayer,
  buildArcgisI3sTilesDeckLayers,
  i3sBaseElevation,
  i3sDocumentRequestUrl,
  i3sTilesetLngLat,
  i3sVerticalOffset,
  isArcgisI3sTilesLayer,
  persistI3sTilesetCenter,
  probeI3sLayerKind,
  ARCGIS_I3S_SOURCE_KIND,
  THREE_D_TILES_DECK_LOAD_OPTIONS,
} from "../packages/plugins/src/plugins/arcgis-i3s-tiles";
import { loadI3sLoader } from "../packages/plugins/src/plugins/i3s-loader";
import type { GeoLibreDeckGL } from "../packages/plugins/src/types";
import { useAppStore } from "../packages/core/src/store";
import {
  isArcgisI3sSceneLayerUrl,
  isArcgisViewUnsupportedTilesetUrl,
} from "../packages/core/src/three-d-tiles";
import type { GeoLibreLayer } from "../packages/core/src/types";

describe("isArcgisI3sSceneLayerUrl", () => {
  it("matches SceneServer endpoints", () => {
    for (const url of [
      "https://tiles.arcgis.com/tiles/ab/arcgis/rest/services/SF_Bldgs/SceneServer/layers/0",
      "https://services.arcgis.com/ab/arcgis/rest/services/Trees/SceneServer",
      "https://example.com/server/rest/services/City/SceneServer?token=xyz",
      "https://host/SceneServer/",
    ]) {
      assert.equal(isArcgisI3sSceneLayerUrl(url), true, url);
    }
  });

  it("does not match non-I3S URLs", () => {
    for (const url of [
      "https://example.com/tileset.json",
      "https://tile.googleapis.com/v1/3dtiles/root.json",
      "https://services.arcgis.com/ab/arcgis/rest/services/Roads/FeatureServer/0",
      "https://example.com/scenes/my-scene.json",
    ]) {
      assert.equal(isArcgisI3sSceneLayerUrl(url), false, url);
    }
  });

  it("ignores surrounding whitespace", () => {
    assert.equal(isArcgisI3sSceneLayerUrl("  https://host/City/SceneServer  "), true);
  });
});

describe("isArcgisViewUnsupportedTilesetUrl", () => {
  it("refuses Google Photorealistic and I3S URLs, and takes other tilesets", () => {
    for (const url of [
      "https://tile.googleapis.com/v1/3dtiles/root.json?key=abc",
      "https://tiles.arcgis.com/tiles/ab/arcgis/rest/services/SF_Bldgs/SceneServer/layers/0",
    ]) {
      assert.equal(isArcgisViewUnsupportedTilesetUrl(url), true, url);
    }
    for (const url of [
      "https://example.com/tileset.json",
      "https://tiles.arcgis.com/tiles/ab/arcgis/rest/services/City/3DTilesServer/tileset.json",
    ]) {
      assert.equal(isArcgisViewUnsupportedTilesetUrl(url), false, url);
    }
  });
});

describe("isArcgisI3sTilesLayer", () => {
  const base: GeoLibreLayer = {
    id: "x",
    name: "x",
    type: "3d-tiles",
    source: { sourceId: "x", type: ARCGIS_I3S_SOURCE_KIND, url: "u" },
    visible: true,
    opacity: 1,
    style: {},
    metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
  } as unknown as GeoLibreLayer;

  it("matches a 3d-tiles layer with the arcgis-i3s source kind", () => {
    assert.equal(isArcgisI3sTilesLayer(base), true);
  });

  it("rejects other 3d-tiles layers and other types", () => {
    assert.equal(
      isArcgisI3sTilesLayer({
        ...base,
        metadata: { sourceKind: "google-photorealistic-3d-tiles" },
      } as unknown as GeoLibreLayer),
      false,
    );
    assert.equal(
      isArcgisI3sTilesLayer({
        ...base,
        type: "raster",
      } as unknown as GeoLibreLayer),
      false,
    );
  });
});

describe("arcgisI3sSceneLayerName", () => {
  it("derives the service name from the SceneServer path", () => {
    assert.equal(
      arcgisI3sSceneLayerName(
        "https://tiles.arcgis.com/tiles/ab/arcgis/rest/services/SF_Bldgs/SceneServer/layers/0",
      ),
      "SF_Bldgs",
    );
    assert.equal(
      arcgisI3sSceneLayerName(
        "https://services.arcgis.com/ab/arcgis/rest/services/Trees/SceneServer",
      ),
      "Trees",
    );
    assert.equal(
      arcgisI3sSceneLayerName(
        "https://example.com/server/rest/services/City/SceneServer?token=xyz",
      ),
      "City",
    );
  });

  it("decodes percent-encoded service names", () => {
    assert.equal(
      arcgisI3sSceneLayerName("https://host/rest/services/My%20City/SceneServer"),
      "My City",
    );
  });

  it("returns null when there is no SceneServer service segment", () => {
    assert.equal(arcgisI3sSceneLayerName("https://example.com/tileset.json"), null);
  });

  it("falls back to the raw segment on a malformed percent-escape", () => {
    assert.equal(
      arcgisI3sSceneLayerName("https://host/rest/services/Bad%ZZName/SceneServer"),
      "Bad%ZZName",
    );
  });
});

describe("THREE_D_TILES_DECK_LOAD_OPTIONS", () => {
  // Regression guard: @loaders.gl otherwise fetches its parsing workers from the
  // unpkg CDN at runtime, which the Tauri desktop CSP blocks. Workers must stay
  // disabled, and `worker` must be nested under `core` (the documented shape; a
  // top-level `worker` only works via a deprecated backwards-compat alias).
  it("disables loaders.gl workers via core.worker", () => {
    assert.equal(THREE_D_TILES_DECK_LOAD_OPTIONS.core.worker, false);
  });

  // Issue #2560: loaders.gl ratchets the error target up on every tile load
  // over the memory cap, so zooming in could drop to a coarser level of detail.
  it("keeps the screen-space error fixed rather than memory-adjusted", () => {
    assert.equal(THREE_D_TILES_DECK_LOAD_OPTIONS.tileset.memoryAdjustedScreenSpaceError, false);
  });
});

describe("loaders.gl copies", () => {
  // The overlay draws through deck.gl's Tile3DLayer, which loads a scene with
  // the `load` and Tileset3D its own @deck.gl/geo-layers resolves, and the
  // loader from `loadI3sLoader` (i3s-loader.ts), this package's own, which the
  // tests load scenes with too. The drift guards in this file import `load` and
  // Tileset3D from the repo root, so this checks that those are still deck.gl's
  // copies, not the ones this package nests.
  it("loads scenes with the loaders.gl copies deck.gl's Tile3DLayer uses", () => {
    const fromApp = createRequire(
      new URL("../apps/geolibre-desktop/src/lib/app-api.ts", import.meta.url),
    );
    const fromDeck = createRequire(fromApp.resolve("@deck.gl/geo-layers"));
    const fromTest = createRequire(import.meta.url);
    for (const name of ["@loaders.gl/core", "@loaders.gl/tiles"]) {
      assert.equal(fromTest.resolve(name), fromDeck.resolve(name), name);
    }
  });
});

describe("applyThreeDTilesTilesetMemoryLimit", () => {
  // Issue #2560: Tileset3D's cache trims against a field that stays at 32 MB
  // whatever maximumMemoryUsage the load options pass.
  it("syncs the tileset cache cap with the configured memory limit", () => {
    const tileset = { maximumMemoryUsage: 32 };
    applyThreeDTilesTilesetMemoryLimit(tileset);
    assert.equal(
      tileset.maximumMemoryUsage,
      THREE_D_TILES_DECK_LOAD_OPTIONS.tileset.maximumMemoryUsage,
    );
  });

  // Drift guard for a @loaders.gl bump: run the helper on a real Tileset3D, so
  // a renamed or lazily initialised cache field fails here instead of the fix
  // silently turning into a no-op.
  it("raises a real loaders.gl Tileset3D cache cap from its 32 MB default", () => {
    const tileset = new Tileset3D(
      {
        asset: { version: "1.0" },
        root: { boundingVolume: { sphere: [0, 0, 0, 1] }, geometricError: 1, refine: "REPLACE" },
        url: "https://example.com/tileset.json",
        basePath: "https://example.com",
        type: "TILES3D",
        lodMetricType: "geometricError",
        lodMetricValue: 1,
      } as never,
      { ...THREE_D_TILES_DECK_LOAD_OPTIONS.tileset },
    );
    assert.equal(tileset.maximumMemoryUsage, 32);
    applyThreeDTilesTilesetMemoryLimit(tileset);
    assert.equal(
      tileset.maximumMemoryUsage,
      THREE_D_TILES_DECK_LOAD_OPTIONS.tileset.maximumMemoryUsage,
    );
  });

  it("ignores values that are not a tileset", () => {
    const other = { name: "not a tileset" };
    applyThreeDTilesTilesetMemoryLimit(other);
    assert.deepEqual(other, { name: "not a tileset" });
    assert.doesNotThrow(() => applyThreeDTilesTilesetMemoryLimit(null));
  });
});

describe("buildArcgisI3sTilesDeckLayer", () => {
  const layer = {
    id: "i3s-1",
    name: "Scene",
    type: "3d-tiles",
    source: {
      sourceId: "i3s-1",
      type: ARCGIS_I3S_SOURCE_KIND,
      url: "https://host/City/SceneServer",
    },
    visible: true,
    opacity: 0.5,
    style: {},
    metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
  } as unknown as GeoLibreLayer;

  /** The Tile3DLayer props for the layer, at another URL or for a sublayer if given. */
  function build({
    meshLayer,
    url,
    sublayer,
  }: { meshLayer?: unknown; url?: string; sublayer?: { url: string; id: number } } = {}) {
    const props: Record<string, unknown>[] = [];
    class FakeTile3DLayer {
      constructor(p: Record<string, unknown>) {
        props.push(p);
      }
    }
    const deckGL = {
      geoLayers: { Tile3DLayer: FakeTile3DLayer },
    } as unknown as GeoLibreDeckGL;
    const at = url === undefined ? layer : { ...layer, source: { ...layer.source, url } };
    buildArcgisI3sTilesDeckLayer(at, { deckGL, loader: {}, meshLayer }, sublayer);
    return props[0];
  }

  const i3sOptions = (props: Record<string, unknown> | undefined) =>
    (props?.loadOptions as { i3s?: Record<string, unknown> } | undefined)?.i3s;

  it("passes the shared main-thread load options to the Tile3DLayer", () => {
    // The whole point of the CSP fix: the constructed layer must carry
    // core.worker === false so parsing never falls back to a CDN worker. The
    // call site spreads the shared constant into a fresh object, so compare by
    // value rather than reference.
    const props = build();
    const options = props?.loadOptions as {
      tileset: unknown;
      core: { worker: boolean; fetch?: unknown };
    };
    assert.deepEqual(options.tileset, THREE_D_TILES_DECK_LOAD_OPTIONS.tileset);
    assert.equal(options.core.worker, false);
  });

  it("loads I3S vertices as small lng/lat offsets, not absolute positions", () => {
    // Absolute Earth-centred positions lose about half a metre in 32-bit
    // floats, which shattered small geometry such as window mullions.
    const options = build()?.loadOptions as { i3s?: { coordinateSystem?: string } };
    assert.equal(options.i3s?.coordinateSystem, "lnglat-offsets");
  });

  it("draws a service root from its layer 0, the one the kind probe reads", () => {
    // The loader reads a scene layer only from a `.../layers/<n>` document with
    // no trailing slash. Given anything else, it parses the reply as tile
    // content and draws nothing.
    const root = "https://host/City/SceneServer";
    for (const [url, data] of [
      [root, `${root}/layers/0`],
      [`${root}/`, `${root}/layers/0`],
      [`${root}?f=pjson`, `${root}/layers/0?f=pjson`],
      [`${root}/layers/2`, `${root}/layers/2`],
      [`${root}/layers/2/`, `${root}/layers/2`],
    ]) {
      assert.equal(build({ url })?.data, data, url);
    }
    // A Building Scene Layer's sublayer is drawn from its own URL.
    const sublayer = { url: `${root}/layers/0/sublayers/3`, id: 3 };
    assert.equal(build({ sublayer })?.data, sublayer.url);
  });

  it("passes a token in the layer URL on to the loader's later requests", () => {
    // The loader builds the node page, node, geometry, texture and attribute
    // URLs without the layer URL's query, and adds a token only from i3s.token.
    const url = "https://host/City/SceneServer/layers/0?token=abc";
    assert.equal(build({ url })?.data, url);
    assert.deepEqual(i3sOptions(build({ url })), {
      coordinateSystem: "lnglat-offsets",
      token: "abc",
    });
    // A service root's token goes with its layer 0, and a Building Scene
    // Layer's sublayer URLs keep the token of the layer URL they come from.
    assert.equal(
      i3sOptions(build({ url: "https://host/City/SceneServer?token=abc" }))?.token,
      "abc",
    );
    const sublayer = { url: "https://host/City/SceneServer/layers/0/sublayers/3?token=abc", id: 3 };
    assert.equal(i3sOptions(build({ sublayer }))?.token, "abc");
    // ArcGIS reads parameter names in any case, so these count too, and the
    // first token with a value is the one passed on.
    for (const cased of [
      "https://host/City/SceneServer/layers/0?TOKEN=abc",
      "https://host/City/SceneServer/layers/0?t%6Fken=abc",
      "https://host/City/SceneServer/layers/0?token=&Token=abc",
    ]) {
      assert.equal(i3sOptions(build({ url: cased }))?.token, "abc", cased);
    }
    // Without a token, or with an empty one, the loader gets the shared options.
    for (const plain of [
      "https://host/City/SceneServer/layers/0",
      "https://host/City/SceneServer/layers/0?token=",
    ]) {
      assert.deepEqual(i3sOptions(build({ url: plain })), { coordinateSystem: "lnglat-offsets" });
    }
  });

  it("fetches layer documents as JSON and leaves other requests alone", async () => {
    const fetchImpl = (build()?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("{}");
    }) as typeof fetch;
    try {
      const base = "https://example.com/arcgis/rest/services/B/SceneServer/layers/0";
      await fetchImpl(base);
      await fetchImpl(new Request(`${base}/nodepages/0`));
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, [
      "https://example.com/arcgis/rest/services/B/SceneServer/layers/0?f=json",
      "https://example.com/arcgis/rest/services/B/SceneServer/layers/0/nodepages/0",
    ]);
  });

  it("keeps a Request's method, headers and body, and lets init override them", async () => {
    const fetchImpl = (build()?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const seen: {
      url: string;
      method: string;
      header: string | null;
      body: string;
      init?: RequestInit;
    }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input as Request;
      seen.push({
        url: request.url,
        method: request.method,
        header: request.headers.get("x-test"),
        body: await request.text(),
        init,
      });
      return new Response("{}");
    }) as typeof fetch;
    try {
      const base = "https://example.com/arcgis/rest/services/B/SceneServer/layers/0";
      await fetchImpl(
        new Request(base, { method: "POST", headers: { "x-test": "1" }, body: "payload" }),
        { headers: { "x-test": "2" } },
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(
      seen[0].url,
      "https://example.com/arcgis/rest/services/B/SceneServer/layers/0?f=json",
    );
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].header, "1");
    assert.equal(seen[0].body, "payload");
    // init is passed on as given, so fetch applies it over the Request.
    assert.deepEqual(seen[0].init, { headers: { "x-test": "2" } });
  });

  it("hands the loader each response with no token in its URL", async () => {
    const fetchImpl = (build()?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      const response = new Response("{}", { headers: { "content-type": "application/json" } });
      // The URL pinned the way Tauri's HTTP plugin pins it, so it can't be
      // redefined, and the flags of a redirected cross-origin response.
      return Object.defineProperties(response, {
        url: { value: url },
        redirected: { value: true },
        type: { value: "cors" },
      });
    }) as typeof fetch;
    const layer = "https://example.com/B/SceneServer/layers/0";
    const node = `${layer}/nodes/root`;
    try {
      for (const [asked, reported] of [
        [`${layer}?token=abc`, `${layer}?f=json`],
        [`${node}?token=abc`, node],
        [`${node}?TOKEN=abc&x=1`, `${node}?x=1`],
        [`${node}?t%6Fken=abc`, node],
        [node, node],
      ]) {
        const response = await fetchImpl(asked);
        assert.equal(response.url, reported, asked);
        // A copy keeps the status, headers and body, and `redirected` and `type`.
        assert.equal(response.status, 200, asked);
        assert.equal(response.redirected, true, asked);
        assert.equal(response.type, "cors", asked);
        assert.equal(response.headers.get("content-type"), "application/json", asked);
        assert.deepEqual(await response.json(), {}, asked);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    // The requests themselves still carry the token.
    assert.deepEqual(seen, [
      `${layer}?token=abc&f=json`,
      `${node}?token=abc`,
      `${node}?TOKEN=abc&x=1`,
      `${node}?t%6Fken=abc`,
      node,
    ]);
  });

  it("sends a token the loader appends unencoded as Tileset3D sends its own, encoded", async () => {
    // The loader appends `?token=` and i3s.token as they are to the requests it
    // builds (node pages, a legacy layer's root node, textures); Tileset3D
    // encodes the token it adds to the rest.
    const token = "a+b c&d=e#f%g";
    const layer = "https://example.com/B/SceneServer/layers/0";
    const props = build({ url: `${layer}?${new URLSearchParams({ token })}` });
    const fetchImpl = (props?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("{}");
    }) as typeof fetch;
    const texture = `${layer}/nodes/1/textures/0_0`;
    const geometry = `${layer}/nodes/1/geometries/0`;
    try {
      await fetchImpl(`${texture}?token=${token}`);
      await fetchImpl(`${geometry}?${new URLSearchParams({ token })}`);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, [
      `${texture}?token=${encodeURIComponent(token)}`,
      `${geometry}?${new URLSearchParams({ token })}`,
    ]);
    for (const url of seen) assert.equal(new URL(url).searchParams.get("token"), token, url);
  });

  it("leaves Tileset3D's encoded token alone when it starts with the raw one", async () => {
    // Tileset3D sends `a%25` as `a%2525`, which starts with the `?token=a%25`
    // the loader appends, so only a match at the URL's end is the loader's.
    const token = "a%25";
    const layer = "https://example.com/B/SceneServer/layers/0";
    const props = build({ url: `${layer}?${new URLSearchParams({ token })}` });
    const fetchImpl = (props?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("{}");
    }) as typeof fetch;
    const texture = `${layer}/nodes/1/textures/0_0`;
    const geometry = `${layer}/nodes/1/geometries/0`;
    try {
      // The loader builds a texture's URL with the raw token, and Tileset3D a
      // tile's geometry URL with the token encoded.
      await fetchImpl(`${texture}?token=${token}`);
      await fetchImpl(`${geometry}?${new URLSearchParams({ token })}`);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, [`${texture}?token=a%2525`, `${geometry}?token=a%2525`]);
    for (const url of seen) assert.equal(new URL(url).searchParams.get("token"), token, url);
  });

  it("hands the loader a status-0 response as it came, since a copy can't take that status", async () => {
    const fetchImpl = (build()?.loadOptions as { core: { fetch: typeof fetch } }).core.fetch;
    const realFetch = globalThis.fetch;
    let returned: Response | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // What a `redirect: "manual"` fetch gets for a redirect: status 0, with its URL.
      returned = Object.defineProperties(Response.error(), {
        url: { value: url },
        type: { value: "opaqueredirect" },
      });
      return returned;
    }) as typeof fetch;
    try {
      const node = "https://example.com/B/SceneServer/layers/0/nodes/root";
      assert.equal(await fetchImpl(`${node}?token=abc`), returned);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  // Drift guard for a @loaders.gl bump: load scenes with the real I3SLoader and
  // Tileset3D from documents a stub fetch serves, so a change in how they build
  // request URLs fails here.
  const sceneLayer = "https://scene.example/City/SceneServer/layers/0";
  const layerDocument = {
    id: 0,
    layerType: "3DObject",
    spatialReference: { wkid: 4326 },
    fullExtent: { xmin: -122.41, ymin: 37.79, xmax: -122.39, ymax: 37.81, zmin: 0, zmax: 20 },
  };
  type SceneTile = {
    contentUrl: string;
    textureUrl: string;
    attributeUrls: string[];
  };

  /**
   * Load the scene at `sceneLayer`, with `token` (`abc` unless given) in its URL,
   * as the overlay does, recording each request. With `draw`, then draw it from
   * right above, as the layer would, so the root's child loads too. With
   * `content`, then load the root's content as well. That load fails once the
   * root's texture is requested: Node can't decode the texture.
   */
  async function loadScene(
    documents: Record<string, unknown>,
    { draw = false, token = "abc", content = false } = {},
  ) {
    const props = build({ url: `${sceneLayer}?${new URLSearchParams({ token })}` });
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      const document = documents[url.split("?")[0]];
      const response = document
        ? new Response(JSON.stringify(document))
        : new Response("", { status: 404 });
      // A browser's response reports the URL it came from.
      return Object.defineProperty(response, "url", { value: url });
    }) as typeof fetch;
    try {
      const loader = (await loadI3sLoader()) as Parameters<typeof load>[1];
      const loadOptions = props?.loadOptions as Parameters<typeof load>[2];
      const tileset = (await load(props?.data as string, loader, loadOptions)) as {
        root: SceneTile;
      };
      const tileset3d = new Tileset3D(tileset as ConstructorParameters<typeof Tileset3D>[0], {
        loadOptions,
        // Issue no tile content requests unless the test asks for the root's.
        maxRequests: content ? 1 : 0,
      });
      await tileset3d.tilesetInitializationPromise;
      // Its failure comes after the requests the test checks.
      if (content) await tileset3d.root?.loadContent().catch(() => false);
      if (draw) {
        await tileset3d.selectTiles([
          new WebMercatorViewport({
            id: "check",
            longitude: -122.4,
            latitude: 37.8,
            zoom: 17,
            width: 800,
            height: 600,
          }),
        ]);
        // Every request the tests check has gone out by now, since selecting
        // the tiles requests the root's child. Loading the child takes a few
        // milliseconds more; wait up to 5 s for it, so even a slow runner
        // finishes it while the stub fetch is in place.
        const deadline = Date.now() + 5000;
        while (!tileset3d.roots.check?.children.length && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      return { seen, root: tileset.root, tileset3d };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  it("sends a URL's token only to the layer's own host", async () => {
    // The loader adds i3s.token to each request it builds from the layer URL,
    // and Tileset3D adds it to each node and tile content URL. Those are the
    // layer URL with a path appended, so the names, keys, hrefs and child ids
    // in a scene's documents can't send the token anywhere else, not even
    // ones that are another host's URLs. Drawing the scene loads the root's
    // child too: by its node page, or a legacy node by its id, not its href.
    const elsewhere = "https://elsewhere.example/x";
    const obb = { center: [-122.4, 37.8, 10], halfSize: [10, 10, 10], quaternion: [0, 0, 0, 1] };
    const legacyChild = {
      id: elsewhere,
      mbs: [-122.4, 37.8, 10, 50],
      lodSelection: [{ metricType: "maxScreenThreshold", maxError: 1 }],
      children: [],
    };
    const scenes: Record<string, Record<string, unknown>> = {
      "node pages (I3S 1.7 and later)": {
        [sceneLayer]: {
          ...layerDocument,
          nodePages: { nodesPerPage: 64, lodSelectionMetricType: "maxScreenThresholdSQ" },
          materialDefinitions: [
            { pbrMetallicRoughness: { baseColorTexture: { textureSetDefinitionId: 0 } } },
          ],
          textureSetDefinitions: [{ formats: [{ name: elsewhere, format: "jpg" }] }],
          geometryDefinitions: [{ geometryBuffers: [{ offset: 8 }] }],
          attributeStorageInfo: [{ key: elsewhere, name: "OBJECTID" }],
        },
        [`${sceneLayer}/nodepages/0`]: {
          nodes: [
            {
              index: 0,
              obb,
              lodThreshold: 1,
              children: [64],
              mesh: {
                geometry: { definition: 0, resource: 0 },
                material: { definition: 0, resource: 0 },
                attribute: { resource: 0 },
              },
            },
          ],
        },
        // The root's child is on the next page, so loading it is a request.
        [`${sceneLayer}/nodepages/1`]: {
          nodes: [{ index: 64, obb, lodThreshold: 1, children: [] }],
        },
      },
      "legacy (I3S 1.6)": {
        [sceneLayer]: layerDocument,
        [`${sceneLayer}/nodes/root`]: {
          id: "root",
          mbs: [-122.4, 37.8, 10, 100],
          lodSelection: [{ metricType: "maxScreenThreshold", maxError: 1 }],
          children: [{ id: elsewhere, href: elsewhere, mbs: [-122.4, 37.8, 10, 50] }],
          geometryData: [{ href: elsewhere }],
          textureData: [{ href: elsewhere }],
          attributeData: [{ href: elsewhere }],
        },
        [`${sceneLayer}/nodes/${elsewhere}`]: legacyChild,
        // The other host serves the node too, so a request there would load.
        [elsewhere]: legacyChild,
      },
    };
    // A token with characters a URL encodes arrives as it came too: the
    // overlay's fetch encodes it where the loader appends it unencoded.
    for (const token of ["abc", "a+b c&d=e#f%g"]) {
      const childRequests: Record<string, string> = {
        // The loader requests a node page, and Tileset3D a legacy node.
        "node pages (I3S 1.7 and later)": `${sceneLayer}/nodepages/1?token=${encodeURIComponent(token)}`,
        "legacy (I3S 1.6)": `${sceneLayer}/nodes/${elsewhere}?${new URLSearchParams({ token })}`,
      };
      for (const [name, documents] of Object.entries(scenes)) {
        const { seen, root, tileset3d } = await loadScene(documents, { draw: true, token });
        // The layer document, its first node page or root node, then the
        // root's child.
        assert.equal(seen.length, 3, name);
        assert.equal(seen[2], childRequests[name], name);
        for (const url of seen) {
          assert.equal(new URL(url).searchParams.get("token"), token, `${name}: ${url}`);
        }
        // To come: the root's content, texture and attributes, and the next
        // nodes, which Tileset3D loads from its own URL.
        const toCome = [
          tileset3d.getTileUrl(root.contentUrl),
          root.textureUrl,
          ...root.attributeUrls,
          tileset3d.url,
        ];
        for (const url of [...seen, ...toCome]) {
          assert.equal(new URL(url).origin, "https://scene.example", `${name}: ${url}`);
        }
      }
    }
  });

  it("sends the texture token the loader appends to a tile's content as it came", async () => {
    // The loader appends the raw token to a tile's texture URL as it parses
    // the tile's content, which the scene tests above never load. Loading the
    // root's content requests its texture before the geometry is read, so a
    // loader that put the token anywhere but the URL's end fails here.
    const token = "a+b c&d=e#f%g";
    const node = `${sceneLayer}/nodes/root`;
    const { seen } = await loadScene(
      {
        [sceneLayer]: layerDocument,
        [node]: {
          id: "root",
          mbs: [-122.4, 37.8, 10, 100],
          lodSelection: [{ metricType: "maxScreenThreshold", maxError: 1000 }],
          geometryData: [{ href: "./geometries/0" }],
          textureData: [{ href: "./textures/0_0" }],
        },
        // Any body of 4 bytes or more gets the loader as far as the texture.
        [`${node}/./geometries/0`]: { geometry: "not a buffer" },
      },
      { token, content: true },
    );
    const texture = seen.find((url) => url.includes("/textures/"));
    assert.equal(texture, `${node}/./textures/0_0?token=${encodeURIComponent(token)}`);
    assert.equal(new URL(texture).searchParams.get("token"), token);
  });

  it("builds a legacy layer's content URLs from its node's URL, not inside the token", async () => {
    // The loader appends an I3S 1.6 node's geometry, texture and attribute
    // paths to the URL its document came from, query and all. With the token
    // left on that URL, each path landed inside the token's value
    // (`.../nodes/root?token=abc/./geometries/0`), so none of them loaded.
    const { root, tileset3d } = await loadScene({
      [sceneLayer]: layerDocument,
      [`${sceneLayer}/nodes/root`]: {
        id: "root",
        mbs: [-122.4, 37.8, 10, 100],
        lodSelection: [{ metricType: "maxScreenThreshold", maxError: 1000 }],
        geometryData: [{ href: "./geometries/0" }],
        textureData: [{ href: "./textures/0_0" }],
        attributeData: [{ href: "./attributes/f_0/0" }],
      },
    });
    const node = `${sceneLayer}/nodes/root`;
    // Tileset3D adds the token to the content URL, and the loader adds it to
    // the texture and attribute URLs as it requests them.
    assert.equal(tileset3d.getTileUrl(root.contentUrl), `${node}/./geometries/0?token=abc`);
    assert.equal(root.textureUrl, `${node}/./textures/0_0`);
    assert.deepEqual(root.attributeUrls, [`${node}/attributes/f_0/0`]);
  });

  it("draws I3S meshes with GeoLibre's mesh layer when it is loaded", () => {
    class MeshLayer {}
    assert.deepEqual(build({ meshLayer: MeshLayer })?._subLayerProps, {
      mesh: { type: MeshLayer },
    });
    assert.equal(build()?._subLayerProps, undefined);
  });

  it("returns null when the deck.gl class or loader is missing", () => {
    assert.equal(buildArcgisI3sTilesDeckLayer(layer, { deckGL: null, loader: {} }), null);
    assert.equal(
      buildArcgisI3sTilesDeckLayer(layer, {
        deckGL: { geoLayers: { Tile3DLayer: class {} } } as unknown as GeoLibreDeckGL,
        loader: null,
      }),
      null,
    );
  });
});

describe("i3sTilesetLngLat", () => {
  it("returns the [lng, lat] pair from a cartographic center", () => {
    assert.deepEqual(i3sTilesetLngLat({ cartographicCenter: [10, 20, 30] }), [10, 20]);
  });

  it("returns null for missing, malformed, or non-finite centers", () => {
    assert.equal(i3sTilesetLngLat(null), null);
    assert.equal(i3sTilesetLngLat({}), null);
    assert.equal(i3sTilesetLngLat({ cartographicCenter: [Number.NaN, 20] }), null);
    assert.equal(i3sTilesetLngLat({ cartographicCenter: ["a", "b"] as unknown as number[] }), null);
  });

  it("rejects centers outside the valid lng/lat range", () => {
    assert.equal(i3sTilesetLngLat({ cartographicCenter: [200, 20] }), null);
    assert.equal(i3sTilesetLngLat({ cartographicCenter: [10, 95] }), null);
  });
});

describe("persistI3sTilesetCenter", () => {
  function seedI3sLayer(): GeoLibreLayer {
    const layer = {
      id: "i3s-1",
      name: "Scene",
      type: "3d-tiles",
      source: { sourceId: "i3s-1", type: ARCGIS_I3S_SOURCE_KIND, url: "u" },
      visible: true,
      opacity: 1,
      style: {},
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
    } as unknown as GeoLibreLayer;
    useAppStore.setState({ layers: [layer] });
    return layer;
  }

  it("writes the tileset center into layer.metadata.center", () => {
    seedI3sLayer();
    persistI3sTilesetCenter("i3s-1", { cartographicCenter: [-122.4, 37.8, 0] });
    assert.deepEqual(useAppStore.getState().layers[0].metadata.center, [-122.4, 37.8]);
  });

  it("skips a redundant store write when the center is unchanged", () => {
    seedI3sLayer();
    persistI3sTilesetCenter("i3s-1", { cartographicCenter: [-122.4, 37.8, 0] });
    const afterFirst = useAppStore.getState().layers[0];
    persistI3sTilesetCenter("i3s-1", { cartographicCenter: [-122.4, 37.8, 0] });
    // No write means the layer object reference is untouched.
    assert.equal(useAppStore.getState().layers[0], afterFirst);
  });

  it("ignores invalid centers and unknown / non-I3S layers", () => {
    seedI3sLayer();
    persistI3sTilesetCenter("i3s-1", { cartographicCenter: [Number.NaN, 1] });
    assert.equal(useAppStore.getState().layers[0].metadata.center, undefined);
    assert.doesNotThrow(() =>
      persistI3sTilesetCenter("missing", { cartographicCenter: [1, 2, 3] }),
    );
  });
});

describe("i3sDocumentRequestUrl", () => {
  const base = "https://services5.arcgis.com/x/ArcGIS/rest/services/Library/SceneServer";

  it("asks an ArcGIS Server for a layer document as JSON", () => {
    assert.equal(i3sDocumentRequestUrl(`${base}/layers/0`), `${base}/layers/0?f=json`);
    assert.equal(
      i3sDocumentRequestUrl(`${base}/layers/0/sublayers/23`),
      `${base}/layers/0/sublayers/23?f=json`,
    );
    assert.equal(
      i3sDocumentRequestUrl(`${base}/layers/0?token=t`),
      `${base}/layers/0?token=t&f=json`,
    );
  });

  it("leaves node pages, resources and an explicit format alone", () => {
    for (const url of [
      `${base}/layers/0/nodepages/3`,
      `${base}/layers/0/nodes/1/geometries/0`,
      `${base}/layers/0?f=pjson`,
      "not a url",
    ]) {
      assert.equal(i3sDocumentRequestUrl(url), url);
    }
  });
});

describe("probeI3sLayerKind", () => {
  const base = "https://services5.arcgis.com/x/ArcGIS/rest/services/Library/SceneServer";
  const stubDeps = {
    deckGL: {
      geoLayers: {
        Tile3DLayer: class FakeTile3DLayer {
          props: Record<string, unknown>;
          constructor(props: Record<string, unknown>) {
            this.props = props;
          }
        },
      },
    } as unknown as GeoLibreDeckGL,
    loader: {},
  };

  it("keys failed probes by URL so updating a layer's URL probes the new endpoint", async () => {
    const badLayer = {
      id: "i3s-probe-1",
      name: "Scene",
      type: "3d-tiles",
      source: { sourceId: "i3s-probe-1", type: ARCGIS_I3S_SOURCE_KIND, url: `${base}/layers/99` },
      visible: true,
      opacity: 1,
      style: {},
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
    } as unknown as GeoLibreLayer;
    useAppStore.setState({ layers: [badLayer] });

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/layers/99")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          layerType: "Building",
          sublayers: [
            {
              id: 0,
              name: "Overview",
              layerType: "3DObject",
              visibility: true,
            },
          ],
        }),
      );
    }) as typeof fetch;
    try {
      await probeI3sLayerKind(badLayer);
      // Failed probe does not write to metadata, draws badLayer as a mesh fallback,
      // and leaves an updated URL unprobed until its own probe finishes.
      assert.equal(useAppStore.getState().layers[0].metadata.i3sKind, undefined);
      assert.equal(buildArcgisI3sTilesDeckLayers(badLayer, stubDeps).length, 1);
      const updatedLayer = {
        ...badLayer,
        source: { ...badLayer.source, url: `${base}/layers/0` },
      } as unknown as GeoLibreLayer;
      useAppStore.setState({ layers: [updatedLayer] });
      assert.deepEqual(buildArcgisI3sTilesDeckLayers(updatedLayer, stubDeps), []);

      await probeI3sLayerKind(updatedLayer);
      assert.equal(useAppStore.getState().layers[0].metadata.i3sKind, "building");
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  });

  it("re-probes a successfully probed layer after its URL changes", async () => {
    const building = {
      id: "i3s-probe-url-change",
      name: "Scene",
      type: "3d-tiles",
      source: {
        sourceId: "i3s-probe-url-change",
        type: ARCGIS_I3S_SOURCE_KIND,
        url: `${base}/layers/0`,
      },
      visible: true,
      opacity: 1,
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
    } as unknown as GeoLibreLayer;
    useAppStore.setState({ layers: [building] });

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/layers/5")) {
        return new Response(JSON.stringify({ layerType: "3DObject" }));
      }
      return new Response(
        JSON.stringify({
          layerType: "Building",
          sublayers: [{ id: 0, name: "Overview", layerType: "3DObject", visibility: true }],
        }),
      );
    }) as typeof fetch;
    try {
      await probeI3sLayerKind(building);
      const probed = useAppStore.getState().layers[0];
      assert.equal(probed.metadata.i3sKind, "building");
      assert.equal(probed.metadata.i3sProbedUrl, `${base}/layers/0`);

      // A URL edit keeps the old Building metadata until the new probe lands,
      // but the stale sublayer tree is not drawn in the meantime.
      const moved = {
        ...probed,
        source: { ...probed.source, url: `${base}/layers/5` },
      } as unknown as GeoLibreLayer;
      useAppStore.setState({ layers: [moved] });
      assert.deepEqual(buildArcgisI3sTilesDeckLayers(moved, stubDeps), []);

      await probeI3sLayerKind(moved);
      const reprobed = useAppStore.getState().layers[0];
      assert.equal(reprobed.metadata.i3sKind, "mesh");
      assert.equal(reprobed.metadata.i3sProbedUrl, `${base}/layers/5`);
      assert.equal(reprobed.metadata.i3sBuilding, undefined);
      assert.equal(buildArcgisI3sTilesDeckLayers(reprobed, stubDeps).length, 1);
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  });

  it("does not cache a failed probe when the layer was removed while the probe was in flight", async () => {
    const layer = {
      id: "i3s-probe-removed",
      name: "Scene",
      type: "3d-tiles",
      source: {
        sourceId: "i3s-probe-removed",
        type: ARCGIS_I3S_SOURCE_KIND,
        url: `${base}/layers/77`,
      },
      visible: true,
      opacity: 1,
      style: {},
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND },
    } as unknown as GeoLibreLayer;
    useAppStore.setState({ layers: [layer] });

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      // Simulate the layer being removed while the request is in flight.
      useAppStore.setState({ layers: [] });
      return new Response("Server Error", { status: 500 });
    }) as typeof fetch;
    try {
      await probeI3sLayerKind(layer);
      // If the layer is restored (e.g. via undo), it is not treated as a failed mesh fallback.
      useAppStore.setState({ layers: [layer] });
      assert.deepEqual(buildArcgisI3sTilesDeckLayers(layer, stubDeps), []);
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  });
});

describe("i3sBaseElevation", () => {
  it("reads fullExtent.zmin from a layer document", () => {
    assert.equal(i3sBaseElevation({ fullExtent: { zmin: 383.13, zmax: 445.3 } }), 383.13);
    assert.equal(i3sBaseElevation({ fullExtent: { zmin: -148.8 } }), -148.8);
  });

  it("returns null when the document has no usable zmin", () => {
    assert.equal(i3sBaseElevation({}), null);
    assert.equal(i3sBaseElevation({ fullExtent: { zmin: "383" } }), null);
    assert.equal(i3sBaseElevation({ fullExtent: { zmin: Number.NaN } }), null);
    assert.equal(i3sBaseElevation(null), null);
  });
});

describe("i3sVerticalOffset (issue #3374)", () => {
  const scene = (metadata: Record<string, unknown>, altitudeOffset?: unknown) =>
    ({
      id: "i3s-z",
      type: "3d-tiles",
      source: {
        type: ARCGIS_I3S_SOURCE_KIND,
        url: "https://host/B/SceneServer/layers/0",
        altitudeOffset,
      },
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND, ...metadata },
    }) as unknown as GeoLibreLayer;

  it("lowers a layer with absolute heights onto a flat map", () => {
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: 383 }), false), -383);
  });

  it("keeps absolute heights when the map draws terrain", () => {
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: 383 }), true), 0);
  });

  it("leaves a layer that already reaches sea level where it is", () => {
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: -148.8 }), false), 0);
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: null }), false), 0);
    assert.equal(i3sVerticalOffset(scene({}), false), 0);
  });

  it("adds the user's height offset on top", () => {
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: 383 }, 10), false), -373);
    assert.equal(i3sVerticalOffset(scene({ i3sBaseElevation: 383 }, -5), true), -5);
    assert.equal(i3sVerticalOffset(scene({}, "bad"), false), 0);
  });
});

describe("buildArcgisI3sTilesDeckLayer vertical offset (issue #3374)", () => {
  const grounded = {
    id: "i3s-g",
    name: "Building",
    type: "3d-tiles",
    source: {
      sourceId: "i3s-g",
      type: ARCGIS_I3S_SOURCE_KIND,
      url: "https://host/B/SceneServer/layers/0",
    },
    visible: true,
    opacity: 1,
    style: {},
    metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND, i3sKind: "mesh", i3sBaseElevation: 383 },
  } as unknown as GeoLibreLayer;

  function props(terrain: boolean): Record<string, unknown> {
    let captured: Record<string, unknown> = {};
    class FakeTile3DLayer {
      constructor(p: Record<string, unknown>) {
        captured = p;
      }
    }
    const deckGL = { geoLayers: { Tile3DLayer: FakeTile3DLayer } } as unknown as GeoLibreDeckGL;
    buildArcgisI3sTilesDeckLayer(grounded, { deckGL, loader: {}, terrain });
    return captured;
  }

  it("moves a loaded tileset down by its base elevation on a flat map", () => {
    const onTilesetLoad = props(false).onTilesetLoad as (tileset: unknown) => void;
    const translations: number[][] = [];
    let selected = 0;
    const matrix = {
      clone: () => ({
        translate(offset: number[]) {
          translations.push(offset);
          return matrix;
        },
      }),
    };
    onTilesetLoad({
      cartographicCenter: [0, 0, 400],
      modelMatrix: matrix,
      selectTiles: async () => {
        selected += 1;
      },
    });
    // At lng 0, lat 0 the surface normal is +X in Earth-centred coordinates.
    assert.equal(translations.length, 1);
    assert.ok(Math.abs(translations[0][0] + 383) < 1e-9);
    assert.equal(selected, 1);
  });

  it("names the deck layer after its offset so a new offset reloads the tileset", () => {
    assert.equal(props(false).id, "i3s-g-deck@-383");
    assert.equal(props(true).id, "i3s-g-deck");
  });
});

describe("probeI3sLayerKind base elevation (issue #3374)", () => {
  const url = "https://host/arcgis/rest/services/B/SceneServer/layers/0";
  const deps = {
    deckGL: {
      geoLayers: {
        Tile3DLayer: class {
          constructor(public props: Record<string, unknown>) {}
        },
      },
    } as unknown as GeoLibreDeckGL,
    loader: {},
    terrain: false,
  };
  const scene = (metadata: Record<string, unknown>) =>
    ({
      id: "i3s-zmin",
      name: "Scene",
      type: "3d-tiles",
      source: { sourceId: "i3s-zmin", type: ARCGIS_I3S_SOURCE_KIND, url },
      visible: true,
      opacity: 1,
      style: {},
      metadata: { sourceKind: ARCGIS_I3S_SOURCE_KIND, ...metadata },
    }) as unknown as GeoLibreLayer;

  async function withDocument(doc: unknown, run: () => Promise<void>) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify(doc))) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  }

  it("records fullExtent.zmin, and the layer then draws lowered by it", async () => {
    const layer = scene({});
    useAppStore.setState({ layers: [layer] });
    await withDocument({ layerType: "3DObject", fullExtent: { zmin: 383.1 } }, async () => {
      await probeI3sLayerKind(layer);
      const probed = useAppStore.getState().layers[0];
      assert.equal(probed.metadata.i3sBaseElevation, 383.1);
      const [deckLayer] = buildArcgisI3sTilesDeckLayers(probed, deps) as unknown as {
        props: { id: string };
      }[];
      assert.equal(deckLayer.props.id, "i3s-zmin-deck@-383.1");
    });
  });

  it("does not draw a layer saved before the base elevation until it is re-probed", () => {
    // Probed by an older version: kind and URL known, no base elevation.
    const older = scene({ i3sKind: "mesh", i3sProbedUrl: url });
    assert.deepEqual(buildArcgisI3sTilesDeckLayers(older, deps), []);
    assert.equal(
      buildArcgisI3sTilesDeckLayers(scene({ ...older.metadata, i3sBaseElevation: null }), deps)
        .length,
      1,
    );
  });

  it("keeps the saved Building selection when an older layer is re-probed", async () => {
    const saved = {
      mode: "full",
      overviewId: 0,
      disciplines: [{ id: 2, name: "Walls", layerType: "3DObject", visible: false }],
    };
    const layer = scene({
      i3sKind: "building",
      i3sProbedUrl: url,
      i3sBuildingUrl: url,
      i3sBuilding: saved,
    });
    useAppStore.setState({ layers: [layer] });
    await withDocument(
      {
        layerType: "Building",
        fullExtent: { zmin: 10 },
        sublayers: [
          { id: 0, name: "Overview", modelName: "Overview", layerType: "3DObject" },
          { id: 2, name: "Walls", layerType: "3DObject", visibility: true },
        ],
      },
      async () => {
        await probeI3sLayerKind(layer);
        const probed = useAppStore.getState().layers[0];
        assert.equal(probed.metadata.i3sBaseElevation, 10);
        const building = probed.metadata.i3sBuilding as {
          mode: string;
          disciplines: { id: number; visible: boolean }[];
        };
        assert.equal(building.mode, "full");
        assert.deepEqual(
          building.disciplines.map(({ id, visible }) => ({ id, visible })),
          [{ id: 2, visible: false }],
        );
      },
    );
  });
});
