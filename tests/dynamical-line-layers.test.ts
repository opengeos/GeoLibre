import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { MAP_CRS_CHANGE_EVENT, setActiveMapCrsInfo, useAppStore } from "@geolibre/core";
import type * as maplibregl from "maplibre-gl";
// The installed engine's own cameras, which the package has in it but does not export.
import { createCameraContext } from "../node_modules/maplibre-gl/src/camera/camera_context.ts";
import { getCameraMath } from "../node_modules/maplibre-gl/src/camera/camera_math_factory.ts";
import {
  resize,
  setBearing,
  setCenter,
  setMaxPitch,
  setPitch,
  setZoom,
} from "../node_modules/maplibre-gl/src/camera/camera_updates.ts";
import { projectCamera } from "../node_modules/maplibre-gl/src/camera/project_camera.ts";
import { LngLat } from "../node_modules/maplibre-gl/src/geo/lng_lat.ts";
import { createCameraViewState } from "../node_modules/maplibre-gl/src/store/camera_view_state.ts";
import { arrowAnimationLayerId, generatorArrowLayerId } from "../packages/map/src/style-layer-ids";
import {
  arrowLayerStyle,
  type VectorField,
} from "../packages/plugins/src/plugins/dynamical-arrows";
import {
  movingLines,
  stillReason,
  watchStillReason,
} from "../packages/plugins/src/plugins/dynamical-line-layers";
import {
  LINE_NUMBERS,
  LINE_STEPS,
  latitudeAt,
  MAX_LINES,
  mercatorYAt,
} from "../packages/plugins/src/plugins/dynamical-lines";
import { seedRandom } from "./helpers/seeded-random";

type ScreenPoint = Parameters<ReturnType<typeof getCameraMath>["screenPointToLocation"]>[2];

const WIDTH = 1200;
const HEIGHT = 800;
const PRELUDE = "uniform mat4 u_projection_matrix;";
const GLOBE_PRELUDE = `${PRELUDE}
uniform mat4 u_projection_fallback_matrix;
uniform vec4 u_projection_tile_mercator_coords;
uniform vec4 u_projection_clipping_plane;
uniform float u_projection_transition;`;

/** One call that draws a part of all lines, with the uniforms it is drawn by. */
interface Draw {
  uniforms: Record<string, number[]>;
  /** Where in the buffer the parts start and end, as moments. */
  from: number;
  to: number;
  count: number;
}

/** A graphics context that keeps what it is given. */
function makeGl() {
  const moment = MAX_LINES * LINE_NUMBERS;
  const buffer = new Float32Array((LINE_STEPS + 1) * moment);
  const names = new Set<string>();
  const uniforms: Record<string, number[]> = {};
  const pointers = [0, 0];
  const gl = {
    draws: [] as Draw[],
    /** The moments that were given to it since this was emptied last. */
    uploads: [] as number[],
    /** Programs, buffers and vertex arrays that are not deleted. */
    alive: 0,
    buffer,
    names,
  };
  const keep = (name: string | null, ...values: number[]) => {
    if (name) uniforms[name] = values;
  };
  const known: Record<string, unknown> = {
    drawingBufferWidth: WIDTH,
    drawingBufferHeight: HEIGHT,
    isContextLost: () => false,
    getProgramParameter: (_program: object, what: string) =>
      what === "ACTIVE_UNIFORMS" ? names.size : true,
    getActiveUniform: (_program: object, index: number) => ({ name: [...names][index] }),
    getUniformLocation: (_program: object, name: string) => name,
    shaderSource: (_shader: object, source: string) => {
      for (const [, name] of source.matchAll(/uniform \w+ (\w+);/g)) names.add(name);
    },
    uniform1f: keep,
    uniform2f: keep,
    uniform3f: keep,
    uniform4f: keep,
    uniformMatrix4fv: (name: string | null, _transpose: boolean, matrix: Float32Array) =>
      keep(name, ...matrix),
    bufferSubData: (_target: string, offset: number, data: Float32Array) => {
      buffer.set(data, offset / 4);
      gl.uploads.push(offset / 4 / moment);
    },
    vertexAttribPointer: (attribute: number, ...rest: number[]) => {
      pointers[attribute] = rest[4] / 4 / moment;
    },
    drawArraysInstanced: (_mode: string, _first: number, _corners: number, count: number) => {
      const missing = [...names].filter((name) => !uniforms[name]);
      assert.deepEqual(missing, [], "every uniform of the shaders has a value");
      gl.draws.push({ uniforms: { ...uniforms }, from: pointers[0], to: pointers[1], count });
    },
  };
  for (const thing of ["Program", "Buffer", "VertexArray"]) {
    known[`create${thing}`] = () => {
      gl.alive += 1;
      return {};
    };
    known[`delete${thing}`] = (made: object | null) => {
      if (made) gl.alive -= 1;
    };
  }
  const context = new Proxy(known, {
    get: (target, name: string) => {
      if (name in target) return target[name];
      // Its constants are named by themselves, and whatever else it can do is of no interest.
      return name === name.toUpperCase() ? name : () => ({});
    },
  });
  return { ...gl, gl, context: context as unknown as WebGL2RenderingContext };
}

interface View {
  center: [lng: number, lat: number];
  zoom: number;
  /** Whether the world is repeated. */
  copies: boolean;
  /** By how much less of a place's distance there is to the camera a screen farther south. */
  tilt: number;
  /** The pixel of the middle of a globe, looked at from above the equator at Greenwich. */
  globe: [x: number, y: number] | null;
}

/** A map with a layer of arrows on it, that draws nothing but asks a custom layer to. */
function makeMap(context: WebGL2RenderingContext, arrowsId: string) {
  let view: View = { center: [0, 0], zoom: 4, copies: true, tilt: 0, globe: null };
  const arrows = { id: arrowsId, isHidden: () => !map.showsArrows };
  const layers = new Map<string, { id: string; implementation?: maplibregl.CustomLayerInterface }>([
    [arrows.id, arrows],
  ]);
  const listeners = new Map<string, Set<() => void>>();
  const world = () => 512 * 2 ** view.zoom;
  const middle = () => [(view.center[0] + 180) / 360, mercatorYAt(view.center[1])];
  const radius = () => world() / (2 * Math.PI);

  /** The matrix of a flat map, or of the ball of radius 1 that a globe is, column by column. */
  const matrix = () => {
    const [x, y] = view.globe ? [0, 0] : middle();
    const size = view.globe ? radius() : world();
    const across = (2 * size) / WIDTH;
    const down = ((view.globe ? 2 : -2) * size) / HEIGHT;
    const nearer = (-view.tilt * size) / HEIGHT;
    const [left, top] = view.globe ?? [WIDTH / 2, HEIGHT / 2];
    const shift = [(2 * left) / WIDTH - 1 - x * across, 1 - (2 * top) / HEIGHT - y * down];
    return [
      ...[across, 0, 0, 0],
      ...[0, down, 0, nearer],
      ...[0, 0, 0, 0],
      ...[shift[0], shift[1], 0, 1 - y * nearer],
    ];
  };

  const map = {
    showsArrows: true,
    paint: { "icon-opacity": 1, "icon-opacity-transition": { duration: 0 } } as object,
    repaints: 0,
    terrain: null as object | null,
    listeners,
    /** What the map gives a custom layer to place things by. */
    projection: (): object => ({
      mainMatrix: matrix(),
      fallbackMatrix: matrix(),
      tileMercatorCoords: [0, 0, 1, 1],
      clippingPlane: [0, 0, 1, 0],
      projectionTransition: view.globe ? 1 : 0,
    }),
    get view() {
      return view;
    },
    set(next: Partial<View>) {
      view = { ...view, ...next };
    },
    getCanvas: () => ({ clientWidth: WIDTH, clientHeight: HEIGHT }),
    getCenter: () => ({ lng: view.center[0], lat: view.center[1] }),
    getZoom: () => view.zoom,
    getRenderWorldCopies: () => view.copies,
    getPixelRatio: () => 2,
    getTerrain: () => map.terrain,
    getPaintProperty: (_id: string, name: string) => (map.paint as Record<string, unknown>)[name],
    triggerRepaint: () => {
      map.repaints += 1;
    },
    getBounds: () => {
      const reach = (180 * WIDTH) / world();
      return { getWest: () => view.center[0] - reach, getEast: () => view.center[0] + reach };
    },
    project(place: { lng: number; lat: number } | [number, number]) {
      const [lng, lat] = Array.isArray(place) ? place : [place.lng, place.lat];
      const [x, y] = middle();
      if (view.globe) {
        const [east, north] = [lng, lat].map((degrees) => (degrees * Math.PI) / 180);
        return {
          x: view.globe[0] + Math.sin(east) * Math.cos(north) * radius(),
          y: view.globe[1] - Math.sin(north) * radius(),
        };
      }
      const south = (mercatorYAt(lat) - y) * world();
      const depth = 1 - (view.tilt * south) / HEIGHT;
      return {
        x: WIDTH / 2 + (((lng + 180) / 360 - x) * world()) / depth,
        y: HEIGHT / 2 + south / depth,
      };
    },
    unproject([pixelX, pixelY]: [number, number]) {
      if (view.globe) {
        let right = (pixelX - view.globe[0]) / radius();
        let up = (view.globe[1] - pixelY) / radius();
        // Beside the globe, it is the place at its edge that is nearest.
        const past = Math.max(1, Math.hypot(right, up));
        [right, up] = [right / past, up / past];
        const ahead = Math.sqrt(Math.max(0, 1 - right ** 2 - up ** 2));
        const degrees = 180 / Math.PI;
        return { lng: Math.atan2(right, ahead) * degrees, lat: Math.asin(up) * degrees };
      }
      const [x, y] = middle();
      const below = pixelY - HEIGHT / 2;
      const south = below / (1 + (view.tilt * below) / HEIGHT);
      const depth = 1 - (view.tilt * south) / HEIGHT;
      return {
        lng: (x + ((pixelX - WIDTH / 2) * depth) / world()) * 360 - 180,
        lat: latitudeAt(y + south / world()),
      };
    },
    getLayer: (id: string) => layers.get(id),
    getLayersOrder: () => [...layers.keys()],
    addLayer(layer: maplibregl.CustomLayerInterface) {
      assert.ok(!layers.has(layer.id));
      layers.set(layer.id, { id: layer.id, implementation: layer });
      layer.onAdd?.(map as never, context);
    },
    removeLayer(id: string) {
      const layer = layers.get(id);
      layers.delete(id);
      layer?.implementation?.onRemove?.(map as never, context);
    },
    /** What a new basemap does: the layers go without being told, and then they are added again. */
    replaceStyle() {
      const custom = [...layers.values()].flatMap(({ implementation }) => implementation ?? []);
      for (const { id } of custom) layers.delete(id);
      for (const layer of custom) map.addLayer(layer);
    },
    /** Restore the style's arrow layer after a simulated context-loss rebuild. */
    restoreArrows() {
      layers.set(arrows.id, arrows);
    },
    moveLayer: () => {},
    setLayoutProperty: () => {},
    setGlobalStateProperty: () => {},
    on: (event: string, listener: () => void) =>
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener)),
    off: (event: string, listener: () => void) => listeners.get(event)?.delete(listener),
  };
  return map;
}

/** What a system asks for about motion. */
function motionQuery(matches: boolean) {
  const listeners = new Set<() => void>();
  return {
    matches,
    listeners,
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
  };
}

const originalWindow = (globalThis as { window?: unknown }).window;
let motion: ReturnType<typeof motionQuery>;
let restoreRandom: () => void;

beforeEach(() => {
  restoreRandom = seedRandom();
  motion = motionQuery(false);
  const window = Object.assign(new EventTarget(), {
    matchMedia: (query: string) => (query.includes("prefers-reduced-motion") ? motion : null),
  });
  Object.assign(globalThis, { window });
});

afterEach(() => {
  restoreRandom();
  mock.timers.reset();
  mock.restoreAll();
  Object.assign(globalThis, { window: originalWindow });
});

describe("moving lines on a map", () => {
  const field = (east: number, north = 0) =>
    ({ at: () => ({ east, north }) }) as unknown as VectorField;
  let clock: number;
  let id: string;
  let graphics: ReturnType<typeof makeGl>;
  let map: ReturnType<typeof makeMap>;
  let lines: ReturnType<typeof movingLines>;

  beforeEach(() => {
    clock = 1000;
    mock.method(performance, "now", () => clock);
    mock.timers.enable({ apis: ["setTimeout"] });
    const store = useAppStore.getState();
    store.newProject();
    const none = { type: "FeatureCollection" as const, features: [] };
    id = store.addGeoJsonLayer("Wind", none, undefined, null, {
      style: arrowLayerStyle(20, true, true),
    });
    graphics = makeGl();
    map = makeMap(graphics.context, generatorArrowLayerId(id));
    lines = movingLines(map as unknown as maplibregl.Map);
  });

  afterEach(() => useAppStore.getState().newProject());

  const layer = () => map.getLayer(arrowAnimationLayerId(id))?.implementation;

  /** Have the map draw a frame. Returns what the lines draw in it. */
  const frame = (milliseconds = 33) => {
    const animation = layer();
    assert.ok(animation);
    clock += milliseconds;
    graphics.gl.draws = [];
    graphics.gl.uploads = [];
    const { globe } = map.view;
    animation.render(graphics.context, {
      shaderData: {
        variantName: globe ? "globe" : "mercator",
        vertexShaderPrelude: globe ? GLOBE_PRELUDE : PRELUDE,
        define: "",
      },
      defaultProjectionData: map.projection(),
    } as unknown as maplibregl.CustomRenderMethodInput);
    return graphics.gl.draws;
  };
  const frames = (count: number) => {
    for (let index = 0; index < count; index += 1) frame();
  };

  /** Where the shader puts the heads of the lines, in pixels, by the life each line is in. */
  const heads = (): Map<number, [x: number, y: number]> => {
    const draws = graphics.gl.draws.filter(({ uniforms }) => uniforms.u_is_head[0] === 1);
    assert.ok(draws.length > 0);
    const found = new Map<number, [number, number]>();
    const { uniforms, to, count } = draws[0];
    const row = (index: number, [x, y, z]: number[]) => {
      const m = uniforms.u_projection_matrix;
      return m[index] * x + m[4 + index] * y + m[8 + index] * z + m[12 + index];
    };
    const [originX, originY] = uniforms.u_origin;
    for (let line = 0; line < count; line += 1) {
      const start = (to * MAX_LINES + line) * LINE_NUMBERS;
      const [x, y, life] = graphics.buffer.subarray(start, start + LINE_NUMBERS);
      if (life === 0) continue;
      let point = [x + originX, y + originY, 0];
      if (map.view.globe) {
        const [turn, lat] = [2 * Math.PI * point[0], (latitudeAt(point[1]) * Math.PI) / 180];
        point = [-Math.sin(turn) * Math.cos(lat), Math.sin(lat), -Math.cos(turn) * Math.cos(lat)];
        assert.ok(point[2] > -0.01, "on the side of the globe that faces the screen");
      } else {
        point[0] += uniforms.u_repeats[0] * Math.floor(uniforms.u_middle[0] - x + 0.5);
      }
      const depth = row(3, point);
      assert.ok(depth > 0, "in front of the camera");
      const pixel = [row(0, point) / depth, row(1, point) / depth];
      found.set(life, [((1 + pixel[0]) / 2) * WIDTH, ((1 - pixel[1]) / 2) * HEIGHT]);
    }
    return found;
  };

  /** Every part of the screen has lines for the ground that is in it: one for 330 pixels. */
  const expectEvenLines = (
    found: [x: number, y: number][],
    isGround: (x: number, y: number) => boolean,
  ) => {
    const inParts = (pixels: Iterable<[x: number, y: number]>) => {
      const counts = Array.from({ length: 16 }, () => 0);
      for (const [x, y] of pixels) {
        const [column, row] = [Math.floor((4 * x) / WIDTH), Math.floor((4 * y) / HEIGHT)];
        if (column >= 0 && column < 4 && row >= 0 && row < 4) counts[4 * row + column] += 1;
      }
      return counts;
    };
    const ground: [number, number][] = [];
    for (let x = 5; x < WIDTH; x += 10) {
      for (let y = 5; y < HEIGHT; y += 10) {
        if (isGround(x, y)) ground.push([x, y]);
      }
    }
    const counts = inParts(found);
    for (const [index, tens] of inParts(ground).entries()) {
      const expected = (tens * 100) / 330;
      const isEven = Math.abs(counts[index] - expected) < 15 + 0.25 * expected;
      assert.ok(isEven, `${counts[index]} lines in part ${index}, not ${expected}`);
    }
  };
  const expectLinesOnAllGround = () => {
    const { globe, zoom } = map.view;
    const [middleX, middleY] = globe ?? [WIDTH / 2, HEIGHT / 2];
    const radius = globe ? (512 * 2 ** zoom) / (2 * Math.PI) : Infinity;
    const found = [...heads().values()];
    expectEvenLines(found, (x, y) => Math.hypot(x - middleX, y - middleY) < radius);
    const atEdge = found.filter(([x, y]) => Math.hypot(x - middleX, y - middleY) > radius - 6);
    assert.ok(atEdge.length < 0.03 * found.length, `${atEdge.length} at the edge of the globe`);
  };

  const views: Record<string, Partial<View>> = {
    "a flat map": {},
    "a flat map around the 180th meridian": { center: [179.9, 40] },
    "a flat world that is not repeated": { copies: false, zoom: 2 },
    "a tilted map": { tilt: 0.8, center: [20, 50] },
    "a globe beside the middle": { zoom: 3, globe: [450, 500] },
    "a place at the deepest zoom": { zoom: 22, center: [139.7, 35.7] },
  };
  for (const [name, view] of Object.entries(views)) {
    it(`moves lines over ${name}, and keeps them as long as they are in view`, () => {
      map.set(view);
      lines.draw(id, field(20));
      frames(15);
      const before = heads();
      frame();
      const after = heads();
      const kept = [...before].filter(([life]) => after.has(life));
      assert.ok(kept.length > 0.98 * before.size, `${kept.length} of ${before.size} are kept`);
      for (const [life, [x, y]] of kept) {
        const now = after.get(life);
        assert.ok(now);
        // 96 pixels in 0.9 seconds, where the scale is that of the map's middle.
        const isNearMiddle = Math.hypot(x - WIDTH / 2, y - HEIGHT / 2) < 20;
        const [right, down] = [now[0] - x, now[1] - y];
        if (view.globe) assert.ok(right >= -0.05 && right < 3.6, `${right}, ${down}`);
        else if (isNearMiddle || !view.tilt) {
          assert.ok(Math.abs(right - 3.52) < 0.1 && Math.abs(down) < 0.1, `${right}, ${down}`);
        }
        assert.ok(now[0] > -55 && now[0] < WIDTH + 55 && now[1] > -55 && now[1] < HEIGHT + 55);
      }

      expectLinesOnAllGround();
    });
  }

  // Where a place is on screen is worked out the way MapLibre's shaders do it, which it can change.
  for (const [projection, zoom] of [
    ["mercator", 4.3],
    ["globe", 1.2],
  ] as const) {
    it(`agrees with the installed MapLibre on a turned and tilted ${projection} map`, () => {
      const isGlobe = projection === "globe";
      const context = createCameraContext({ projection });
      let state = setMaxPitch(createCameraViewState(), 85);
      state = resize(state, context, WIDTH, HEIGHT);
      state = setCenter(state, context, new LngLat(-30, 48));
      state = setZoom(state, context, zoom);
      state = setBearing(setPitch(state, 40), 35);
      const camera = projectCamera(state, context);
      const math = getCameraMath(camera);
      const helper = context.worldCoordinateHelper;
      const project = ({ lng, lat }: { lng: number; lat: number }) =>
        math.locationToScreenPoint(camera, helper, new LngLat(lng, lat));
      map.set({ zoom, copies: false, globe: isGlobe ? [WIDTH / 2, HEIGHT / 2] : null });
      Object.assign(map, {
        project,
        getCenter: () => state.center,
        unproject: ([x, y]: [number, number]) =>
          math.screenPointToLocation(camera, helper, { x, y } as ScreenPoint),
        projection: () => math.getProjectionDataForCustomLayer(camera, isGlobe),
      });

      /** Where the lines' heads are for MapLibre, by the life each line is in. */
      const places = () => {
        const { uniforms, to, count } = graphics.gl.draws[graphics.gl.draws.length - 1];
        assert.equal(uniforms.u_is_head[0], 1);
        const [originX, originY] = isGlobe
          ? uniforms.u_origin
          : [-uniforms.u_edges[0], -uniforms.u_edges[1]];
        const found = new Map<number, [number, number]>();
        for (let line = 0; line < count; line += 1) {
          const start = (to * MAX_LINES + line) * LINE_NUMBERS;
          const [x, y, life] = graphics.buffer.subarray(start, start + LINE_NUMBERS);
          const place = new LngLat((x + originX) * 360 - 180, latitudeAt(y + originY));
          if (life === 0 || math.isLocationOccluded(camera, helper, place)) continue;
          const pixel = project(place);
          found.set(life, [pixel.x, pixel.y]);
        }
        return found;
      };
      const expectEven = () =>
        expectEvenLines([...places().values()], (x, y) =>
          math.isPointOnMapSurface(camera, helper, { x, y } as ScreenPoint),
        );
      // Without wind every line stays for the 1.5 seconds that one lasts at least. Were it taken to
      // be elsewhere on screen, it would make way for others there.
      lines.draw(id, field(0));
      frame();
      const calm = places();
      expectEven();
      frames(40);
      const still = places();
      // But for a line or two right on the edge of the globe.
      const stay = [...calm].filter(([life]) => still.has(life));
      assert.ok(stay.length > 0.99 * calm.size, `${stay.length} of ${calm.size} stay`);
      for (const [life, pixel] of stay) assert.deepEqual(still.get(life), pixel);

      lines.draw(id, field(20));
      frames(15);
      expectEven();
      const before = places();
      frame();
      const after = places();
      const kept = [...before].filter(([life]) => after.has(life));
      assert.ok(kept.length > 0.97 * before.size, `${kept.length} of ${before.size} are kept`);
      const nearMiddle = kept.filter(
        ([, [x, y]]) => Math.hypot(x - WIDTH / 2, y - HEIGHT / 2) < 25,
      );
      assert.ok(nearMiddle.length > 0);
      for (const [life, [x, y]] of nearMiddle) {
        const now = after.get(life);
        assert.ok(now);
        // 3.52 pixels to the east, which is turned by 35 degrees and then tilted by 40.
        const [right, down] = [now[0] - x, now[1] - y];
        assert.ok(Math.hypot(right - 2.88, down + 1.55) < 0.35, `${right}, ${down}`);
      }
    });
  }

  it("keeps the lines in view when the map moves, also over the 180th meridian", () => {
    map.set({ center: [179, 0] });
    lines.draw(id, field(20));
    frames(15);
    const before = heads();
    map.set({ center: [-179, 10] });
    frame();
    const after = heads();
    // Two degrees are 45.5 pixels, and ten to the north about 230.
    const down = (0.5 - mercatorYAt(10)) * 512 * 2 ** 4;
    const inView = [...before].filter(([, [x, y]]) => x > 10 && y + down < HEIGHT);
    const kept = inView.filter(([life]) => after.has(life));
    assert.ok(kept.length > 0.95 * inView.length, `${kept.length} of ${inView.length}`);
    for (const [life, [x, y]] of kept) {
      const now = after.get(life);
      assert.ok(now);
      assert.ok(Math.abs(now[0] - (x - 45.5 + 3.5)) < 0.1 && Math.abs(now[1] - (y + down)) < 0.1);
    }
    expectLinesOnAllGround();
  });

  it("goes on where the lines were after a pause, as when the page was hidden", () => {
    lines.draw(id, field(20));
    frames(15);
    const before = heads();
    frame(60_000);
    const after = heads();
    const kept = [...before].filter(([life]) => after.has(life));
    assert.ok(kept.length > 0.85 * before.size, `${kept.length} of ${before.size}`);
    for (const [life, [x]] of kept) assert.ok((after.get(life)?.[0] ?? NaN) - x < 11);
  });

  it("draws a line from its end, which has faded out, to its round head", () => {
    lines.draw(id, field(20));
    frames(40);
    const { draws } = graphics.gl;
    // A moment is kept in every third of these frames, so ten of them make up 0.9 seconds.
    assert.equal(draws.length, 10);
    for (const [index, { uniforms, from, to }] of draws.entries()) {
      const [start, end] = uniforms.u_strength;
      assert.ok(start < end, `${start} to ${end}`);
      const next = draws[index + 1];
      assert.equal(uniforms.u_is_head[0], next ? 0 : 1);
      if (next) {
        assert.equal(to, next.from, "the parts follow on each other");
        assert.equal(end, next.uniforms.u_strength[0]);
      } else {
        assert.deepEqual([to, end], [LINE_STEPS, 1]);
      }
    }
    assert.equal(draws[0].uniforms.u_strength[0], 0);

    // All parts of a line that is old enough lie one after the other along the wind.
    const placeOf = (moment: number, line: number) => {
      const start = (moment * MAX_LINES + line) * LINE_NUMBERS;
      return graphics.buffer.subarray(start, start + LINE_NUMBERS);
    };
    let long = 0;
    for (let line = 0; line < draws[0].count; line += 1) {
      const parts = draws.map(({ from, to }) => [placeOf(from, line), placeOf(to, line)]);
      if (parts.some(([start, end]) => start[2] !== end[2] || end[2] === 0)) continue;
      long += 1;
      const lengths = parts.map(([start, end]) => (end[0] - start[0]) * 512 * 2 ** 4);
      assert.ok(
        lengths.every((length) => length > 3 && length < 11),
        lengths.join(", "),
      );
    }
    assert.ok(long > 0.5 * draws[0].count, `${long} lines`);
  });

  it("gives the graphics card only what is new, and all of it after a long way", () => {
    lines.draw(id, field(20));
    frames(30);
    const now = LINE_STEPS;
    for (let index = 0; index < 20; index += 1) {
      frame();
      const { uploads } = graphics.gl;
      assert.ok(uploads.length <= 2 && uploads.at(-1) === now, uploads.join());
    }
    // As in a drag, by 100 pixels a frame.
    const all = Array.from({ length: LINE_STEPS + 1 }, (_, moment) => moment);
    for (let index = 1; index <= 30; index += 1) {
      map.set({ center: [(index * 100 * 360) / (512 * 2 ** 4), 0] });
      frame();
      const { uploads } = graphics.gl;
      // The numbers would be too short for places farther from where they are counted from.
      if (index === 21) assert.deepEqual(uploads, all);
      else assert.ok(uploads.length <= 2, `${index}: ${uploads.join()}`);
    }
    // After a jump, lines have come a way that is new as well.
    map.set({ center: [80, 0] });
    frame();
    assert.deepEqual(graphics.gl.uploads, all);
  });

  it("draws the lines on every world that a flat map shows, and on none past its edges", () => {
    map.set({ zoom: 0, copies: true });
    lines.draw(id, field(20));
    const worlds = () => new Set(frame().map(({ uniforms }) => uniforms.u_world[0]));
    frames(3);
    // 1,200 pixels, of which a world is 512.
    assert.deepEqual([...worlds()], [-1, 0, 1]);
    const isOnOneWorld = () => Math.abs(heads().size / (512 ** 2 / 330) - 1) < 0.2;
    assert.ok(isOnOneWorld(), `${heads().size} lines, which all the worlds show`);
    const { u_edges: open } = graphics.gl.draws[0].uniforms;
    assert.ok(open[0] < -5 && open[2] > 5);

    map.set({ copies: false });
    assert.deepEqual([...worlds()], [0]);
    assert.ok(isOnOneWorld(), `${heads().size} lines`);
    const { u_edges: edges } = graphics.gl.draws[0].uniforms;
    // From the middle of the map, where the places are counted from.
    assert.deepEqual(edges, [-0.5, -0.5, 0.5, 0.5]);
    map.set({ globe: [600, 400] });
    assert.deepEqual([...worlds()], [0]);
    assert.ok(graphics.gl.draws[0].uniforms.u_edges[1] < -5, "a globe has ground at its poles");
  });

  it("looks as the layer's arrows are set to look, with an edge that sets it off", () => {
    lines.draw(id, field(20));
    frames(3);
    const look = () => {
      frame();
      const { u_color, u_edge_color, u_half_width, u_edge } = graphics.gl.draws[0].uniforms;
      return { color: u_color, edge: u_edge_color, half: u_half_width[0], reach: u_edge[0] };
    };
    const dark = look();
    assert.deepEqual(
      dark.color.map((part) => Math.round(part * 255)),
      [0x1e, 0x29, 0x3b],
    );
    assert.ok(dark.edge[0] > 0.9, "light around a dark line");
    // In the pixels of a screen that has two for each of the page's.
    assert.deepEqual([dark.half, dark.reach], [1.5, 4]);
    useAppStore.getState().setLayerStyle(id, {
      geometryGeneratorArrowPositiveColor: "#ffffff",
      geometryGeneratorArrowWidth: 4,
    });
    const light = look();
    assert.deepEqual(light.color, [1, 1, 1]);
    assert.ok(light.edge[0] < 0.1, "dark around a light line");
    assert.equal(light.half, 4);
  });

  it("fades with the arrows, in the time that they take", () => {
    lines.draw(id, field(20));
    frames(3);
    const opacity = () => {
      const [first] = frame(100);
      return first ? Number(first.uniforms.u_opacity[0].toFixed(3)) : null;
    };
    assert.equal(opacity(), 1);
    map.paint = { "icon-opacity": 0.4, "icon-opacity-transition": { duration: 0 } };
    assert.equal(opacity(), 0.4);
    // MapLibre fades for 300 ms unless it is told otherwise.
    map.paint = { "icon-opacity": 0 };
    assert.deepEqual([opacity(), opacity(), opacity()], [0.267, 0.133, null]);
    map.paint = { "icon-opacity": 1, "icon-opacity-transition": { duration: 200 } };
    assert.deepEqual([opacity(), opacity(), opacity()], [0.5, 1, 1]);
  });

  it("asks for a frame after each, but for none while there is nothing to see", () => {
    lines.draw(id, field(20));
    map.repaints = 0;
    const asksForAnother = () => {
      const { repaints } = map;
      mock.timers.tick(100);
      return map.repaints - repaints;
    };
    frame();
    assert.equal(map.repaints, 0, "not at once, which would be twice as often as needed");
    // Another reason for a frame, like a drag of the map, does not add to them.
    frame(5);
    assert.equal(asksForAnother(), 1);

    map.showsArrows = false;
    assert.equal(frame().length, 0);
    assert.equal(asksForAnother(), 0);
    map.showsArrows = true;
    assert.ok(frame().length > 0);
    assert.equal(asksForAnother(), 1);

    map.paint = { "icon-opacity": 0, "icon-opacity-transition": { duration: 0 } };
    assert.equal(frame().length, 0);
    assert.equal(asksForAnother(), 0);
    map.paint = {};
    // The store is ahead of the map when a layer is removed.
    useAppStore.getState().removeLayer(id);
    assert.equal(frame().length, 0);
    assert.equal(asksForAnother(), 0);
  });

  it("goes on with the same lines when more of the wind is read or another step is", () => {
    let hasWind = false;
    const partial = {
      at: () => (hasWind ? { east: 20, north: 0 } : null),
    } as unknown as VectorField;
    lines.draw(id, partial);
    const first = layer();
    frames(2);
    assert.equal(heads().size, 0);
    hasWind = true;
    map.repaints = 0;
    lines.draw(id, partial);
    assert.equal(layer(), first);
    assert.equal(map.repaints, 1);
    frame();
    const before = heads();
    assert.ok(before.size > 2000);

    lines.draw(id, field(0, 20));
    frame();
    const after = heads();
    const kept = [...before].filter(([life]) => after.has(life));
    assert.ok(kept.length > 0.9 * before.size);
    for (const [life, [x, y]] of kept) {
      const now = after.get(life);
      assert.ok(now && Math.abs(now[0] - x) < 0.1 && Math.abs(now[1] - y + 3.5) < 0.1);
    }
  });

  it("leaves nothing behind once the arrows are drawn again", () => {
    lines.draw(id, null);
    assert.equal(layer(), undefined, "nothing to end yet");
    lines.draw(id, field(20));
    frame();
    map.set({ globe: [600, 400] });
    frame();
    // One program for each way the map is drawn, a buffer and a vertex array.
    assert.equal(graphics.gl.alive, 4);
    map.repaints = 0;
    lines.draw(id, null);
    assert.equal(layer(), undefined);
    assert.equal(graphics.gl.alive, 0);
    mock.timers.tick(1000);
    assert.equal(map.repaints, 0);
    // And from the start with other lines.
    lines.draw(id, field(20));
    assert.ok(layer());
  });

  it("draws on after a new basemap, and leaves nothing of before behind", () => {
    lines.draw(id, field(20));
    frames(15);
    const before = heads();
    const { alive } = graphics.gl;
    for (let index = 0; index < 3; index += 1) {
      map.replaceStyle();
      frame();
      assert.equal(graphics.gl.alive, alive);
    }
    const all = Array.from({ length: LINE_STEPS + 1 }, (_, moment) => moment);
    assert.deepEqual(graphics.gl.uploads, all, "what is new on the graphics card has no lines yet");
    const kept = [...heads().keys()].filter((life) => before.has(life));
    assert.ok(kept.length > 0.95 * before.size, `${kept.length} of ${before.size}`);
    lines.draw(id, null);
    assert.equal(graphics.gl.alive, 0);
  });

  it("falls back to arrows and stops repainting when shader linking fails", async () => {
    const errors: unknown[] = [];
    mock.method(console, "error", (...args: unknown[]) => errors.push(args));
    const failingContext = new Proxy(graphics.context, {
      get(target, prop, receiver) {
        if (prop === "getProgramParameter") {
          return (_program: object, what: string) => (what === "LINK_STATUS" ? false : 0);
        }
        if (prop === "getProgramInfoLog") return () => "link failed";
        return Reflect.get(target, prop, receiver);
      },
    });
    const failingMap = makeMap(failingContext, generatorArrowLayerId(id));
    const failingLines = movingLines(failingMap as unknown as maplibregl.Map);
    failingLines.draw(id, field(20));
    const animation = failingMap.getLayer(arrowAnimationLayerId(id))?.implementation;
    assert.ok(animation);
    failingMap.repaints = 0;
    animation.render(failingContext, {
      shaderData: { variantName: "mercator", vertexShaderPrelude: PRELUDE, define: "" },
      defaultProjectionData: failingMap.projection(),
    } as unknown as maplibregl.CustomRenderMethodInput);
    assert.ok(
      failingMap.getLayer(arrowAnimationLayerId(id)),
      "the map is still drawing its layers",
    );
    await null;
    assert.equal(failingMap.getLayer(arrowAnimationLayerId(id)), undefined);
    assert.equal(graphics.gl.alive, 0, "failed program, buffer, and VAO are released");
    assert.equal(errors.length, 1);
    mock.timers.tick(1000);
    assert.equal(failingMap.repaints, 0);
  });

  it("pauses on webglcontextlost and restores the custom layer after webglcontextrestored", () => {
    lines.draw(id, field(20));
    frame();
    map.repaints = 0;
    for (const listener of map.listeners.get("webglcontextlost") ?? []) listener();
    mock.timers.tick(1000);
    assert.equal(map.repaints, 0, "pending frame timer is cancelled on context loss");
    // MapLibre drops custom layers when rebuilding style on context loss.
    const customId = arrowAnimationLayerId(id);
    const arrowId = generatorArrowLayerId(id);
    map.removeLayer(customId);
    // Simulate async style restoration: arrows are absent until style.load fires.
    map.removeLayer(arrowId);
    for (const listener of map.listeners.get("webglcontextrestored") ?? []) listener();
    assert.equal(map.getLayer(customId), undefined);
    // Style finishes loading and arrows exist again.
    map.restoreArrows();
    for (const listener of map.listeners.get("style.load") ?? []) listener();
    assert.ok(map.getLayer(customId), "custom layer is restored after style.load");
    assert.ok(frame().length > 0, "lines resume rendering cleanly");
    lines.draw(id, null);
    assert.equal(map.listeners.get("webglcontextlost")?.size, 0);
    assert.equal(map.listeners.get("webglcontextrestored")?.size, 0);
  });

  it("says when its map can draw them", () => {
    assert.equal(lines.canMove(), true);
    let changes = 0;
    const stop = lines.onChange(() => {
      changes += 1;
    });
    map.terrain = {};
    for (const listener of map.listeners.get("terrain") ?? []) listener();
    assert.equal(changes, 1);
    assert.equal(lines.canMove(), false);
    stop();
    assert.equal(map.listeners.get("terrain")?.size, 0);
  });
});

describe("what keeps lines from moving", () => {
  const newMap = () => makeMap(makeGl().context, "arrows");
  const reason = (map: ReturnType<typeof newMap> | null) =>
    stillReason(map as unknown as maplibregl.Map | null);

  it("is the renderer, the system, terrain or a projection, in this order", () => {
    const map = newMap();
    assert.equal(reason(map), null);
    setActiveMapCrsInfo(map, { code: "EPSG:3035" } as never);
    assert.equal(reason(map), "crs");
    map.terrain = {};
    assert.equal(reason(map), "terrain");
    motion.matches = true;
    assert.equal(reason(map), "motion");
    assert.equal(reason(null), "renderer");
  });

  it("is none where the browser does not know what the system asks for", () => {
    Object.assign(globalThis, { window: new EventTarget() });
    const map = newMap();
    assert.equal(reason(map), null);
    watchStillReason(map as unknown as maplibregl.Map, () => {})();
  });

  it("can change at any time", () => {
    const map = newMap();
    let changes = 0;
    const stop = watchStillReason(map as unknown as maplibregl.Map, () => {
      changes += 1;
    });
    const changeAll = () => {
      for (const listener of motion.listeners) listener();
      for (const listener of map.listeners.get("terrain") ?? []) listener();
      window.dispatchEvent(new Event(MAP_CRS_CHANGE_EVENT));
    };
    changeAll();
    assert.equal(changes, 3);
    stop();
    changeAll();
    assert.equal(changes, 3);
  });
});
