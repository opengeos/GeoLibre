import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore } from "../packages/core/src/index";
import { teardownZarrControl } from "../packages/plugins/src/plugins/components/zarr";
import {
  __setComponentsModuleLoaderForTests,
  type ComponentsModules,
} from "../packages/plugins/src/plugins/maplibre-components";
import {
  followDynamicalArrows,
  maplibreDynamicalPlugin,
} from "../packages/plugins/src/plugins/maplibre-dynamical";
import {
  __resetIcechunkRepositoriesForTests,
  repositoryKey,
  shareRepositoryOpen,
} from "../packages/plugins/src/plugins/stac-icechunk";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

type ClickListener = (event: { lngLat: { lng: number; lat: number } }) => void;

/** A map stub with what the pick, the point marker and a zoom to a layer touch. */
function fakeMap() {
  const clicks = new Set<ClickListener>();
  const sources = new Map<string, { data: unknown }>();
  const layers = new Set<string>();
  const canvas = { style: { cursor: "" } };
  let camera = { center: { lng: 0.5, lat: 0.5 }, zoom: 8 };
  let terrain: object | null = null;
  const terrainListeners = new Set<() => void>();
  return {
    getContainer: () => ({ clientWidth: 1024, clientHeight: 512 }),
    getCenter: () => camera.center,
    getZoom: () => camera.zoom,
    jumpTo(to: { center: { lng: number; lat: number } | [number, number]; zoom: number }) {
      const [lng, lat] = Array.isArray(to.center) ? to.center : [to.center.lng, to.center.lat];
      camera = { center: { lng, lat }, zoom: to.zoom };
      // The app writes where a map goes to the store.
      const [x, y] = [360, 180].map((pixels) => pixels / 2 ** to.zoom);
      const bbox: [number, number, number, number] = [lng - x, lat - y, lng + x, lat + y];
      useAppStore.getState().setMapView({ center: [lng, lat], zoom: to.zoom, bbox });
    },
    clicks,
    sources,
    layers,
    canvas,
    getCanvas: () => canvas,
    isStyleLoaded: () => true,
    terrainListeners,
    getTerrain: () => terrain,
    setTerrain(next: object | null) {
      terrain = next;
      for (const listener of terrainListeners) listener();
    },
    on: (type: string, listener: () => void) => {
      if (type === "terrain") terrainListeners.add(listener);
    },
    once: (type: string, listener: ClickListener) => {
      if (type === "click") clicks.add(listener);
    },
    off: (type: string, listener: ClickListener & (() => void)) => {
      if (type === "click") clicks.delete(listener);
      if (type === "terrain") terrainListeners.delete(listener);
    },
    /** Marker draws: a new source, or new data on the existing one. */
    markerWrites: 0,
    getSource(id: string) {
      const source = sources.get(id);
      return source && { ...source, setData: () => void (this.markerWrites += 1) };
    },
    addSource(id: string, source: { data: unknown }) {
      this.markerWrites += 1;
      sources.set(id, source);
    },
    removeSource: (id: string) => void sources.delete(id),
    getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
    addLayer: (layer: { id: string }) => void layers.add(layer.id),
    removeLayer: (id: string) => void layers.delete(id),
  };
}

/** A small dataset whose winds sit in a group with their pressure levels, as the GFS ones do. */
const collection = {
  type: "Collection",
  id: "weather",
  title: "Weather",
  attribution: "Example weather service",
  extent: { spatial: { bbox: [[0, 0, 1, 1]] } },
  "cube:dimensions": {
    init_time: { type: "temporal", unit: "seconds since 1970-01-01" },
    lead_time: { type: "other", unit: "seconds", size: 2 },
    pressure_level: { type: "other", unit: "hPa", size: 2 },
    statistic: { type: "other", unit: "1", size: 2 },
    ensemble_member: { type: "other", unit: "1", size: 2 },
    latitude: { type: "spatial", axis: "y", unit: "degree_north", size: 2, extent: [1, 0] },
    longitude: { type: "spatial", axis: "x", unit: "degree_east", size: 2, extent: [0, 1] },
  },
  "cube:variables": {
    temperature_2m: {
      type: "data",
      dimensions: ["init_time", "statistic", "ensemble_member", "latitude", "longitude"],
      chunks: [1, 1, 1, 2, 2],
      unit: "degree_Celsius",
      long_name: "2 metre temperature",
    },
    "pressure_level/wind_u": {
      type: "data",
      dimensions: ["init_time", "lead_time", "latitude", "longitude", "pressure_level"],
      chunks: [1, 1, 2, 2, 1],
      unit: "m s-1",
      long_name: "U component of wind",
    },
    "pressure_level/wind_v": {
      type: "data",
      dimensions: ["init_time", "lead_time", "latitude", "longitude", "pressure_level"],
      chunks: [1, 1, 2, 2, 1],
      unit: "m s-1",
      long_name: "V component of wind",
    },
    wind_u_10m: {
      type: "data",
      dimensions: ["init_time", "lead_time", "statistic", "latitude", "longitude"],
      chunks: [1, 2, 1, 2, 2],
      unit: "m s-1",
      long_name: "10 metre U wind component",
    },
    wind_v_10m: {
      type: "data",
      dimensions: ["init_time", "lead_time", "statistic", "latitude", "longitude"],
      chunks: [1, 2, 1, 2, 2],
      unit: "m s-1",
      long_name: "10 metre V wind component",
    },
  },
  assets: {
    "icechunk-https": {
      href: "https://example.org/weather.icechunk",
      type: "application/x-icechunk",
    },
  },
};

/** The same on Google WeatherNext's grid: degrees from 0 right round the world, named x and y. */
const world = JSON.parse(
  JSON.stringify(collection)
    .replace('"id":"weather"', '"id":"world"')
    .replace("weather.icechunk", "world.icechunk")
    .replace('"bbox":[[0,0,1,1]]', '"bbox":[[-180,0,180,1]]')
    .replace('"size":2,"extent":[0,1]', '"size":4,"extent":[0,270]')
    .replaceAll('"latitude"', '"y"')
    .replaceAll('"longitude"', '"x"'),
) as typeof collection;

/** Of a grid of plain degrees, which it says no more about: WeatherNext 2 has one, 3 has none. */
const degrees = {
  crs_wkt:
    'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
    'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
};

/** An archive in memory, each array uncompressed in one chunk. */
function archive() {
  const files = new Map<string, Uint8Array>();
  /** Every key asked for. */
  const reads: string[] = [];
  const document = (path: string, body: object) =>
    files.set(
      `/${path}/zarr.json`,
      new TextEncoder().encode(JSON.stringify({ zarr_format: 3, attributes: {}, ...body })),
    );
  const array = (path: string, shape: number[], units: string, values: number[] | string[]) => {
    const words = typeof values[0] === "string";
    document(path, {
      node_type: "array",
      shape,
      data_type: words ? "string" : "float64",
      chunk_grid: { name: "regular", configuration: { chunk_shape: shape } },
      chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
      fill_value: words ? "" : 0,
      codecs: [
        words ? { name: "vlen-utf8" } : { name: "bytes", configuration: { endian: "little" } },
      ],
      attributes: { units },
    });
    // A count, then every word after its own length.
    const texts = words ? values.map((step) => new TextEncoder().encode(String(step))) : [];
    const packed = [
      ...new Uint8Array(Uint32Array.of(texts.length).buffer),
      ...texts.flatMap((text) => [...new Uint8Array(Uint32Array.of(text.length).buffer), ...text]),
    ];
    files.set(
      `/${path}/${["c", ...shape.map(() => 0)].join("/")}`,
      words
        ? Uint8Array.from(packed)
        : new Uint8Array(Float64Array.from(values as number[]).buffer),
    );
  };
  return {
    reads,
    get: async (key: string) => {
      reads.push(key);
      return files.get(key);
    },
    group: (path: string, attributes = {}) => document(path, { node_type: "group", attributes }),
    coordinate: (path: string, steps: number[] | string[], units: string) =>
      array(path, [steps.length], units, steps),
    /** A variable, given what it holds at an index along each axis. */
    variable(path: string, shape: number[], units: string, value: (index: number[]) => number) {
      const size = shape.reduce((product, length) => product * length, 1);
      const values = Array.from({ length: size }, (_, flat) => {
        const index: number[] = [];
        for (let rest = flat, axis = shape.length - 1; axis >= 0; axis -= 1) {
          index.unshift(rest % shape[axis]);
          rest = Math.floor(rest / shape[axis]);
        }
        return value(index);
      });
      array(path, shape, units, values);
    },
  };
}

describe("Dynamical panel", () => {
  let restore: () => void = () => {};
  let container: HTMLElement;
  let maps: { current: ReturnType<typeof fakeMap> };
  let app: GeoLibreAppAPI;
  let otherRenderer: "maplibre" | "cesium";
  let exported: { name: string; text: string }[];

  beforeEach(() => {
    const { document, window } = parseHTML("<html><body></body></html>");
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, { document, window });
    // The panel assigns `select.value`, which linkedom exposes as a getter only.
    const selectProto = window.HTMLSelectElement.prototype;
    const selectValue = Object.getOwnPropertyDescriptor(selectProto, "value");
    Object.defineProperty(selectProto, "value", {
      configurable: true,
      get: selectValue?.get,
      set(next: string) {
        this.setAttribute("value", next);
      },
    });
    const originalFetch = globalThis.fetch;
    // The catalog is not under test: a failed load leaves the panel up with its status line.
    globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
    const originalRenderer = useAppStore.getState().primaryRenderer;
    otherRenderer = originalRenderer === "cesium" ? "maplibre" : "cesium";

    useAppStore.getState().newProject();
    container = document.createElement("div");
    document.body.append(container);
    maps = { current: fakeMap() };
    exported = [];
    app = {
      registerRightPanel: (panel: { render: (el: HTMLElement) => void }) => {
        panel.render(container);
        return () => {};
      },
      openRightPanel: () => {},
      addMapControl: () => true,
      removeMapControl: () => {},
      closeRightPanel: () => {},
      getMap: () => maps.current,
      getMapRenderer: () => useAppStore.getState().primaryRenderer,
      exportTextFile: async (name: string, text: string) => void exported.push({ name, text }),
    } as unknown as GeoLibreAppAPI;
    maplibreDynamicalPlugin.activate(app);

    restore = () => {
      maplibreDynamicalPlugin.deactivate?.(app);
      useAppStore.getState().newProject();
      useAppStore.getState().setPrimaryRenderer(originalRenderer);
      globalThis.fetch = originalFetch;
      __resetIcechunkRepositoriesForTests();
      teardownZarrControl(app);
      __setComponentsModuleLoaderForTests(null);
      if (selectValue) Object.defineProperty(selectProto, "value", selectValue);
      else delete (selectProto as { value?: unknown }).value;
      Object.assign(globalThis, { document: originalDocument, window: originalWindow });
    };
  });

  afterEach(() => restore());

  const pickButton = (): HTMLButtonElement => {
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      /Pick a point on the map|Esc to cancel/.test(candidate.textContent ?? ""),
    ) as HTMLButtonElement | undefined;
    assert.ok(button);
    return button;
  };

  it("cancels a pending point pick when the renderer changes", () => {
    const map = maps.current;
    const button = pickButton();
    button.click();
    assert.equal(map.clicks.size, 1);
    assert.equal(map.canvas.style.cursor, "crosshair");
    assert.match(button.textContent ?? "", /Esc to cancel/);

    useAppStore.getState().setPrimaryRenderer(otherRenderer);

    // The listener left the replaced map, and the button offers a fresh pick.
    assert.equal(map.clicks.size, 0);
    assert.equal(map.canvas.style.cursor, "");
    assert.equal(button.textContent, "Pick a point on the map");
  });

  it("leaves the picked point to the restart a renderer swap brings, drawing nothing on the old map", () => {
    const before = maps.current;
    pickButton().click();
    const [click] = before.clicks;
    click({ lngLat: { lng: -81, lat: 48.9 } });
    assert.equal(before.layers.size, 1);
    const written = before.markerWrites;

    // The app's order: the store subscriber runs inside setPrimaryRenderer while the old map is
    // still the control map; the new map mounts afterwards.
    useAppStore.getState().setPrimaryRenderer(otherRenderer);
    assert.equal(before.markerWrites, written, "no marker drawn on the map being replaced");

    // Then the plugin manager restarts the plugin on the new map, as restoreProjectState does.
    maps.current = fakeMap();
    maplibreDynamicalPlugin.deactivate?.(app);
    maplibreDynamicalPlugin.activate(app);
    assert.equal(maps.current.sources.size, 0, "the restarted panel has no picked point");
    assert.equal(pickButton().textContent, "Pick a point on the map");
  });

  /** Choose an entry of one of the panel's lists. */
  const choose = async (value: string) => {
    const option = await found(() => container.querySelector(`option[value="${value}"]`));
    const select = option.closest("select");
    assert.ok(select);
    for (const other of select.querySelectorAll("option")) other.removeAttribute("selected");
    option.setAttribute("selected", "");
    select.dispatchEvent(new window.Event("change"));
  };

  /** Open the panel on one of the small datasets, with a variable chosen. */
  const openDataset = async (variable: string, dataset = collection) => {
    const files = archive();
    const longitudes = dataset === world ? [0, 90, 180, 270] : [0, 1];
    const columns = longitudes.length;
    files.coordinate("init_time", [0, 21600], "seconds since 1970-01-01");
    files.coordinate("lead_time", [0, 21600], "seconds");
    files.coordinate("statistic", ["mean", "standard_deviation"], "1");
    files.coordinate("ensemble_member", [0, 1], "1");
    files.group("pressure_level");
    files.coordinate("pressure_level/lead_time", [0, 10800], "seconds");
    files.coordinate("pressure_level/pressure_level", [1000, 500], "hPa");
    files.coordinate(dataset === world ? "y" : "latitude", [1, 0], "degree_north");
    files.coordinate(dataset === world ? "x" : "longitude", longitudes, "degree_east");
    // Three times as strong at 500 hPa, stronger in the second step, and varying across latitude
    // so range sampling sees a non-degenerate span while keeping lat=0 (at[2]=1) at 3 + at[1].
    files.variable("pressure_level/wind_u", [2, 2, 2, columns, 2], "m s-1", (at) => {
      return (2 + at[1] + at[2]) * (at[4] ? 3 : 1);
    });
    files.variable("pressure_level/wind_v", [2, 2, 2, columns, 2], "m s-1", () => 0);
    files.variable("temperature_2m", [2, 2, 2, 2, columns], "degree_Celsius", (at) => {
      return at[3] + at[4];
    });
    // From the south-west at 5 m/s, then at 10; the older run has nothing yet at its last step.
    const wind = (component: number) => (at: number[]) => {
      if (at[2] === 1) return 100;
      return at[0] === 0 && at[1] === 1 ? Number.NaN : component * (1 + at[1]);
    };
    files.variable("wind_u_10m", [2, 2, 2, 2, columns], "m s-1", wind(3));
    files.variable("wind_v_10m", [2, 2, 2, 2, columns], "m s-1", wind(4));
    __resetIcechunkRepositoriesForTests();
    const { href } = dataset.assets["icechunk-https"];
    await shareRepositoryOpen(repositoryKey(href, "main"), async () => files);
    // The catalog is read once for all the tests, so it always lists both.
    const links = [collection, world].map(({ id }) => ({ rel: "child", href: `./${id}.json` }));
    globalThis.fetch = (async (url: string) =>
      Response.json(
        [collection, world].find(({ id }) => url.endsWith(`/${id}.json`)) ?? { links },
      )) as typeof fetch;
    maplibreDynamicalPlugin.deactivate?.(app);
    maplibreDynamicalPlugin.activate(app);
    await choose(dataset.id);
    await choose(variable);
    return files;
  };

  /** Wait for something the panel shows once its reads are done. */
  const found = async (find: () => Element | null | undefined): Promise<Element> => {
    for (let tries = 0; tries < 200; tries += 1) {
      const element = find();
      if (element) return element;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`the panel never got there: ${container.textContent?.slice(-200)}`);
  };

  /** What a slider says, after a step to the right (or left) when asked for. */
  const sliderText = async (
    axis: string,
    step: boolean | "back" = false,
  ): Promise<string | null | undefined> => {
    await found(() => container.querySelector(`input[aria-label="${axis}"]`));
    if (step) {
      const label = `${step === "back" ? "Previous" : "Next"} ${axis}`;
      const stepButton = container.querySelector(`button[aria-label="${label}"]`);
      assert.ok(stepButton instanceof window.HTMLButtonElement, `missing ${label} button`);
      stepButton.click();
    }
    return container.querySelector(`[data-axis-value="${axis}"]`)?.textContent;
  };

  const layers = () => useAppStore.getState().layers;
  const button = (text: string) => {
    const buttons = Array.from(container.querySelectorAll("button"));
    const match = buttons.find((candidate) => candidate.textContent === text);
    assert.ok(match, `a button named ${text}`);
    return match;
  };

  /** Wait until something holds. */
  const until = async (holds: () => unknown, what: string) => {
    for (let tries = 0; tries < 200; tries += 1) {
      if (holds()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`${what}: ${container.textContent?.slice(-300)}`);
  };

  /** Add the chosen variable to the map, and wait for its layer. */
  const add = async () => {
    const before = new Set(layers().map(({ id }) => id));
    // The button waits for the sliders.
    await until(() => !button("Add to map").disabled, "never ready to add");
    button("Add to map").click();
    await until(() => layers().some(({ id }) => !before.has(id)), "nothing was added");
    await until(() => !button("Add to map").disabled, "never done adding");
    const added = layers().find(({ id }) => !before.has(id));
    assert.ok(added);
    return added.id;
  };
  const layer = (id: string) => {
    const match = layers().find((entry) => entry.id === id);
    assert.ok(match);
    return match;
  };
  /** The step an arrow layer is at, in hours since 1970 and since the run. */
  const arrowStep = (id: string) => {
    const { slice } = layer(id).metadata.dynamicalArrows as { slice: Record<string, number> };
    return [slice.init_time / 3.6e6, slice.lead_time / 3600];
  };
  const speeds = (id: string) => [
    ...new Set(layer(id).geojson?.features.map((arrow) => arrow.properties?.["speed (m/s)"])),
  ];

  /** Pick a point on the map, and wait for its chart. */
  const chartAt = async (lng: number, lat: number) => {
    pickButton().click();
    const [click] = maps.current.clicks;
    click({ lngLat: { lng, lat } });
    await found(() => container.querySelector("svg"));
  };

  it("reads the levels of a variable from its own group, with their unit", async () => {
    await openDataset("pressure_level/wind_u");
    assert.equal(await sliderText("Pressure level"), "1000 hPa");
    assert.equal(await sliderText("Pressure level", true), "500 hPa");
    // A dimension the group repeats is read there too, and one it lacks from the root.
    assert.equal(await sliderText("Lead time", true), "+3 h");
    assert.equal(await sliderText("Forecast run"), "1970-01-01 06:00 UTC");
  });

  it("names the steps of an axis of words, and leaves plain numbers without a unit", async () => {
    await openDataset("temperature_2m");
    assert.equal(await sliderText("Statistic"), "mean");
    assert.equal(await sliderText("Statistic", true), "standard_deviation");
    assert.equal(await sliderText("Ensemble member"), "0");
  });

  /** The lines of the CSV file the chart is saved to. */
  const exportedLines = (): string[] => {
    const buttons = Array.from(container.querySelectorAll("button"));
    const button = buttons.find((candidate) => candidate.textContent === "Download CSV");
    assert.ok(button, "missing Download CSV button");
    button.click();
    assert.ok(exported.length > 0, "Download CSV did not export a file");
    return exported[0].text.trim().split("\n");
  };

  it("exports the series of a variable in a group to a file name without its slash", async () => {
    await openDataset("pressure_level/wind_u");
    await sliderText("Pressure level", true);
    await chartAt(1, 0);
    const lines = exportedLines();
    assert.equal(exported[0]?.name, "weather-pressure_level-wind_u-0.000_1.000.csv");
    assert.deepEqual(lines, [
      "time_utc,pressure_level/wind_u (m s-1)",
      "1970-01-01T06:00:00.000Z,9",
      "1970-01-01T09:00:00.000Z,12",
    ]);
  });

  it("charts a point west of Greenwich on a grid of degrees from 0 to 360", async () => {
    await openDataset("temperature_2m", world);
    // Nearest to 270 degrees east, the last column.
    await chartAt(-100, 0);
    const [, first] = exportedLines();
    assert.equal(first, "1970-01-01T00:00:00.000Z,4,4,4", "its mean, lowest and highest");
  });

  it("draws the colors of a grid of degrees without its CRS", async () => {
    const files = await openDataset("temperature_2m", world);
    files.group("spatial_ref", degrees);
    /** What the renderer is asked to draw. */
    const drawn: { proj4?: string; spatialDimensions?: object }[] = [];
    const control = class {
      on() {}
      off() {}
      hide() {}
      async addLayer(_url: string, _variable: string, options: (typeof drawn)[number]) {
        drawn.push(options);
      }
    };
    __setComponentsModuleLoaderForTests(
      async () => [{ ZarrLayerControl: control }, null] as unknown as ComponentsModules,
    );
    // The button waits for the sliders.
    await until(() => !button("Add to map").disabled, "never ready to add");
    button("Add to map").click();
    await until(() => drawn.length > 0, "nothing was added");
    // With a projection, longitudes would no longer wrap at Greenwich.
    assert.equal(drawn[0].proj4, undefined);
    assert.deepEqual(drawn[0].spatialDimensions, { lat: "y", lon: "x" });
  });

  it("recomputes sampled limits for a new level while keeping manual overrides", async () => {
    await openDataset("pressure_level/wind_u");
    const drawn: { clim?: [number, number] }[] = [];
    const control = class {
      on() {}
      off() {}
      hide() {}
      async addLayer(_url: string, _variable: string, options: (typeof drawn)[number]) {
        drawn.push(options);
      }
    };
    __setComponentsModuleLoaderForTests(
      async () => [{ ZarrLayerControl: control }, null] as unknown as ComponentsModules,
    );
    const addButton = (): HTMLButtonElement => {
      const button = Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === "Add to map",
      );
      assert.ok(button instanceof window.HTMLButtonElement, "missing Add to map button");
      return button;
    };

    assert.equal(await sliderText("Pressure level"), "1000 hPa");
    addButton().click();
    await found(() => (drawn.length === 1 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[0].clim, [-3, 3]);

    // Stepping to 500 hPa must resample rather than reuse 1000 hPa's auto-filled range.
    assert.equal(await sliderText("Pressure level", true), "500 hPa");
    addButton().click();
    await found(() => (drawn.length === 2 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[1].clim, [-9, 9]);

    // Editing only Min keeps the manual Min while still resampling the auto-filled Max.
    const numberInputs = Array.from(container.querySelectorAll('input[type="number"]'));
    assert.equal(numberInputs.length, 2, "expected Min and Max inputs");
    const [minInput, maxInput] = numberInputs as HTMLInputElement[];
    minInput.value = "-5";
    minInput.dispatchEvent(new window.Event("input"));

    const previousButton = container.querySelector('button[aria-label="Previous Pressure level"]');
    assert.ok(previousButton instanceof window.HTMLButtonElement);
    previousButton.click();
    assert.equal(await sliderText("Pressure level"), "1000 hPa");
    addButton().click();
    await found(() => (drawn.length === 3 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[2].clim, [-5, 3]);
    assert.equal(minInput.value, "-5");
    assert.equal(maxInput.value, "3");

    // A manual Min above the sampled Max keeps Min and shifts the automatic Max to stay valid.
    assert.equal(await sliderText("Pressure level", true), "500 hPa");
    minInput.value = "12";
    minInput.dispatchEvent(new window.Event("input"));
    addButton().click();
    await found(() => (drawn.length === 4 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[3].clim, [12, 30]);
    assert.equal(minInput.value, "12");
    assert.equal(maxInput.value, "30");

    // Symmetrically, a manual Max below the sampled Min keeps Max and shifts the automatic Min.
    minInput.value = "";
    minInput.dispatchEvent(new window.Event("input"));
    maxInput.value = "-5";
    maxInput.dispatchEvent(new window.Event("input"));
    previousButton.click();
    assert.equal(await sliderText("Pressure level"), "1000 hPa");
    addButton().click();
    await found(() => (drawn.length === 5 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[4].clim, [-11, -5]);
    assert.equal(minInput.value, "-11");
    assert.equal(maxInput.value, "-5");

    // Setting both bounds manually preserves both across slice changes.
    minInput.value = "-5";
    minInput.dispatchEvent(new window.Event("input"));
    maxInput.value = "5";
    maxInput.dispatchEvent(new window.Event("input"));
    assert.equal(await sliderText("Pressure level", true), "500 hPa");
    addButton().click();
    await found(() => (drawn.length === 6 && !addButton().disabled ? container : null));
    assert.deepEqual(drawn[5].clim, [-5, 5]);
  });

  describe("with a wind as arrows", () => {
    beforeEach(() => maps.current.jumpTo({ center: [0.5, 0.5], zoom: 8 }));

    it("lists winds as arrows above the variables, without what only colors need", async () => {
      await openDataset("temperature_2m");
      const groups = Array.from(container.querySelectorAll("optgroup"), (group) => [
        group.label,
        ...Array.from(group.children, (option) => option.textContent),
      ]);
      assert.deepEqual(groups.slice(-2), [
        ["As arrows or moving lines", "10 metre wind", "Wind (pressure level)"],
        [
          "As colors",
          "2 metre temperature (degree_Celsius)",
          "U component of wind (m s-1)",
          "V component of wind (m s-1)",
          "10 metre U wind component (m s-1)",
          "10 metre V wind component (m s-1)",
        ],
      ]);
      const colormap = () => {
        const labels = Array.from(container.querySelectorAll("label"));
        const label = labels.find(({ textContent }) => textContent?.startsWith("Colormap"));
        return label?.parentElement?.style.display;
      };
      assert.equal(await sliderText("Statistic"), "mean");
      assert.equal(colormap(), "flex");
      await choose("arrows:wind_u_10m");
      // Only the mean of an ensemble has a direction.
      assert.equal(await sliderText("Lead time"), "+0 h");
      assert.ok(!container.querySelector('input[aria-label="Statistic"]'));
      assert.equal(colormap(), "none");
    });

    it("adds the arrows of the view, with the wind they come from", async () => {
      await openDataset("arrows:wind_u_10m");
      const added = layer(await add());
      assert.equal(added.name, "Weather · 10 metre wind · init 1970-01-01 06:00 UTC +0 h mean");
      const arrows = added.geojson?.features ?? [];
      assert.ok(arrows.length > 20);
      for (const { properties } of arrows) {
        // 3 to the east and 4 to the north, so from the south-west.
        assert.deepEqual(properties, { "speed (m/s)": 5, direction: 217 });
      }
      assert.equal(added.style.geometryGenerator, "arrow");
      assert.equal(added.style.geometryGeneratorArrowMaxValue, 5);
      assert.equal(added.style.minZoom, 0);
      assert.deepEqual(added.capabilities, { create: false, update: false, delete: false });
      assert.deepEqual(added.popup, { showFeatureId: false });
      const { dynamicalArrows, ...metadata } = added.metadata;
      const slice = { init_time: 21600000, lead_time: 0 };
      const { drawn, ...wind } = dynamicalArrows as { drawn: { slice: object } };
      assert.deepEqual(wind, { dataset: "weather", variable: "wind_u_10m", slice });
      assert.deepEqual(drawn.slice, slice);
      assert.deepEqual(metadata, {
        viewportLoading: true,
        bounds: [0, 0, 1, 1],
        dynamicalDatasetId: "weather",
        attribution: "Example weather service",
      });
      useAppStore.temporal.getState().undo();
      assert.equal(layers().length, 0, "one step to undo");
    });

    it("draws a wind west of Greenwich on a grid of degrees from 0 to 360", async () => {
      const files = await openDataset("arrows:wind_u_10m", world);
      files.group("spatial_ref", degrees);
      // Between the last column and the first.
      maps.current.jumpTo({ center: [-50, 0.5], zoom: 8 });
      const id = await add();
      assert.deepEqual(maps.current.getCenter(), { lng: -50, lat: 0.5 });
      const arrows = layer(id).geojson?.features ?? [];
      assert.ok(arrows.length > 20);
      for (const { geometry } of arrows) {
        assert.ok(geometry.type === "Point" && Math.abs(geometry.coordinates[0] + 50) < 3);
      }
      assert.deepEqual(speeds(id), [5]);
    });

    it("reads the level of a wind in a group", async () => {
      await openDataset("arrows:pressure_level/wind_u");
      assert.equal(await sliderText("Pressure level", true), "500 hPa");
      const id = await add();
      assert.equal(
        layer(id).name,
        "Weather · Wind (pressure level) · init 1970-01-01 06:00 UTC +0 h 500 hPa",
      );
      // Three times the wind at 1000 hPa, which is 2 m/s in the north of the grid and 3 in the south.
      const winds = speeds(id);
      assert.deepEqual([Math.min(...winds), Math.max(...winds)], [6, 9]);
    });

    it("moves the arrows with the sliders, and keeps a name the user typed", async () => {
      const files = await openDataset("arrows:wind_u_10m");
      const id = await add();
      const stop = followDynamicalArrows({});
      try {
        await sliderText("Lead time", true);
        await until(() => speeds(id).join() === "10", "the arrows never got to the next step");
        assert.match(layer(id).name, / \+6 h mean$/);
        assert.deepEqual(arrowStep(id), [6, 6]);
        useAppStore.getState().updateLayer(id, { name: "Wind today" });
        await sliderText("Lead time", "back");
        await until(() => speeds(id).join() === "5", "the arrows never got back");
        assert.equal(layer(id).name, "Wind today");
        // Both steps are in one chunk, which was read once.
        assert.equal(files.reads.filter((key) => key.startsWith("/wind_u_10m/c/")).length, 1);
      } finally {
        stop();
      }
    });

    it("leaves nothing to undo or save when a slider ends where it started", async () => {
      await openDataset("arrows:wind_u_10m");
      const added = layer(await add());
      useAppStore.setState({ isDirty: false });
      await sliderText("Lead time", true);
      await sliderText("Lead time", "back");
      // Longer than a slider waits before its layer follows.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(layer(added.id), added);
      assert.equal(useAppStore.getState().isDirty, false);
    });

    /** Add a wind as arrows and a variable as colors, the latter at the next lead time if `apart`. */
    const addBoth = async (variable: string, apart = false) => {
      // This renderer draws color layers from the store alone.
      useAppStore.getState().setPrimaryRenderer("arcgis");
      await openDataset("arrows:wind_u_10m");
      const arrows = await add();
      await choose(variable);
      if (apart) await sliderText("Lead time", true);
      const colors = await add();
      return { arrows, colors };
    };
    const run = (id: string) =>
      (layer(id).source.selector as Record<string, { selected: number }>).init_time.selected;

    it("steps arrows and the colors below them together, whichever is chosen", async () => {
      const { arrows, colors } = await addBoth("temperature_2m");
      assert.deepEqual(
        layers().map(({ id }) => id),
        [colors, arrows],
        "the colors, added last, go below the arrows",
      );
      await sliderText("Forecast run", "back");
      await until(() => run(colors) === 0, "the chosen colors never moved");
      await until(() => arrowStep(arrows)[0] === 0, "the arrows did not come along");
      assert.match(layer(arrows).name, /init 1970-01-01 00:00 UTC \+0 h mean$/);

      await choose("arrows:wind_u_10m");
      await sliderText("Forecast run", true);
      await until(() => arrowStep(arrows)[0] === 6, "the chosen arrows never moved");
      await until(() => run(colors) === 1, "the colors did not come along");
      assert.match(layer(colors).name, /init 1970-01-01 06:00 UTC/);
    });

    it("moves only the chosen layer when the two show different steps", async () => {
      const { arrows, colors } = await addBoth("wind_u_10m", true);
      await sliderText("Forecast run", "back");
      await until(() => run(colors) === 0, "the chosen colors never moved");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(arrowStep(arrows), [6, 0]);
      // Brought to the arrows' own steps, the two go together from there on.
      await sliderText("Lead time", "back");
      await sliderText("Forecast run", true);
      await until(() => run(colors) === 1, "the chosen colors never moved back");
      await sliderText("Lead time", true);
      await until(() => arrowStep(arrows)[1] === 6, "the arrows did not come along");
      assert.deepEqual(arrowStep(arrows), [6, 6]);
    });

    it("synchronizes paired layers by coordinate value rather than slider index", async () => {
      // Surface wind has lead_time=[0, 21600]; grouped pressure_level/wind_u has [0, 10800].
      const { arrows, colors } = await addBoth("pressure_level/wind_u");
      const lead = (id: string) =>
        (layer(id).source.selector as Record<string, { selected: number }>).lead_time.selected;
      assert.equal(lead(colors), 0);
      assert.deepEqual(arrowStep(arrows), [6, 0]);

      // Advancing surface wind arrows to +6 h (21600 s) must not move
      // pressure_level colors to +3 h (10800 s).
      await choose("arrows:wind_u_10m");
      await sliderText("Lead time", true);
      await until(() => arrowStep(arrows)[1] === 6, "the arrows did not advance to +6 h");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(lead(colors), 0, "colors stayed at +0 h because +6 h is absent on its axis");

      // Back at +0 h, changing Forecast run (which shares 0 and 21600 on both axes) still syncs.
      await sliderText("Lead time", "back");
      await until(() => arrowStep(arrows)[1] === 0, "the arrows did not return to +0 h");
      await sliderText("Forecast run", "back");
      await until(() => arrowStep(arrows)[0] === 0, "the arrows did not change run");
      await until(() => run(colors) === 0, "colors did not follow the matching run coordinate");
    });

    it("cancels an in-flight arrow add and skips rollback on project change", async () => {
      const files = await openDataset("arrows:wind_u_10m");
      await sliderText("Lead time");
      maps.current.jumpTo({ center: [100, 10], zoom: 6 });
      let releaseRead = () => {};
      let startedChunkRead = false;
      const originalGet = files.get;
      files.get = async (key: string) => {
        if (key.includes("/wind_u_10m/c/")) {
          startedChunkRead = true;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return originalGet(key);
      };

      button("Add to map").click();
      await until(() => startedChunkRead, "arrow chunk read never started");
      // Switch to a new project and move its camera while the old read is still in flight.
      useAppStore.getState().newProject();
      maps.current.jumpTo({ center: [-40, 20], zoom: 4 });
      releaseRead();
      await until(() => !button("Add to map").disabled, "add button stayed disabled");
      assert.equal(layers().length, 0, "arrow layer was not added to the new project");
      assert.deepEqual(
        maps.current.getCenter(),
        { lng: -40, lat: 20 },
        "new project camera was not rolled back",
      );
    });

    it("cancels an in-flight arrow add when the renderer switches to the 3D globe", async () => {
      const files = await openDataset("arrows:wind_u_10m");
      await sliderText("Lead time");
      let releaseRead = () => {};
      let startedChunkRead = false;
      const originalGet = files.get;
      files.get = async (key: string) => {
        if (key.includes("/wind_u_10m/c/")) {
          startedChunkRead = true;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return originalGet(key);
      };

      button("Add to map").click();
      await until(() => startedChunkRead, "arrow chunk read never started");
      useAppStore.getState().setPrimaryRenderer("cesium");
      releaseRead();
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(layers().length, 0, "arrow layer was not committed on cesium");
    });

    it("charts the speed of a wind", async () => {
      await openDataset("arrows:wind_u_10m");
      await chartAt(1, 0);
      assert.match(container.textContent ?? "", /10 metre wind speed at 0\.000, 1\.000/);
      const lines = exportedLines();
      assert.equal(exported[0]?.name, "weather-wind_speed_10m-0.000_1.000.csv");
      assert.deepEqual(lines, [
        "time_utc,wind_speed_10m (m s-1)",
        "1970-01-01T06:00:00.000Z,5",
        "1970-01-01T12:00:00.000Z,10",
      ]);
    });

    describe("that moves", () => {
      const motionBox = () => {
        const labels = Array.from(container.querySelectorAll("label"));
        const label = labels.find(({ textContent }) => textContent?.startsWith("Draw as"));
        assert.ok(label?.parentElement);
        return label.parentElement;
      };
      const isShown = (element: Element | null | undefined) =>
        (element as HTMLElement | null | undefined)?.style.display !== "none";
      /** What the panel says about lines that do not move, if anything. */
      const hint = () => {
        const line = motionBox().querySelector("p");
        return isShown(line) ? line?.textContent : null;
      };
      const info = (id: string) =>
        layer(id).metadata.dynamicalArrows as { moving?: boolean; drawn: object };

      it("offers moving lines for a wind only, and adds it with their look", async () => {
        await openDataset("temperature_2m");
        assert.equal(isShown(motionBox()), false);
        await choose("arrows:wind_u_10m");
        assert.equal(isShown(motionBox()), true);
        await choose("lines");
        assert.equal(hint(), null);
        const id = await add();
        assert.equal(info(id).moving, true);
        assert.ok(info(id).drawn);
        const { geometryGenerator, geometryGeneratorArrowMaxLength } = layer(id).style;
        assert.equal(geometryGenerator, "arrow");
        assert.equal(geometryGeneratorArrowMaxLength, 96);
        // The arrows are there as well, for clicks, the legend and other maps.
        assert.deepEqual(speeds(id), [5]);
      });

      it("changes the wind it added last to the other way at once", async () => {
        await openDataset("arrows:wind_u_10m");
        const id = await add();
        const arrows = layer(id).style;
        assert.equal(info(id).moving, undefined);
        await choose("lines");
        assert.equal(info(id).moving, true);
        assert.notDeepEqual(layer(id).style, arrows);
        await choose("arrows");
        assert.ok(!info(id).moving);
        assert.deepEqual(layer(id).style, arrows);

        // Another wind is chosen now, and this one is left as it is.
        await choose("arrows:pressure_level/wind_u");
        await choose("lines");
        assert.ok(!info(id).moving);
      });

      it("says what keeps the lines from moving, as long as it does", async () => {
        await openDataset("arrows:wind_u_10m");
        maps.current.setTerrain({ source: "dem" });
        assert.equal(hint(), null, "no word about lines that nobody asked for");
        await choose("lines");
        assert.match(hint() ?? "", /While 3D terrain is on/);
        maps.current.setTerrain(null);
        assert.equal(hint(), null);

        const listeners = new Set<() => void>();
        const motion = {
          matches: true,
          addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
          removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
        };
        Object.assign(window, { matchMedia: () => motion });
        const openAgain = async () => {
          maplibreDynamicalPlugin.activate(app);
          for (const value of ["weather", "arrows:wind_u_10m", "lines"]) await choose(value);
        };
        maplibreDynamicalPlugin.deactivate?.(app);
        assert.equal(maps.current.terrainListeners.size, 0);
        await openAgain();
        assert.match(hint() ?? "", /Your system asks for less motion/);
        motion.matches = false;
        for (const listener of listeners) listener();
        assert.equal(hint(), null);
        maplibreDynamicalPlugin.deactivate?.(app);
        assert.equal(listeners.size, 0);

        // The other renderers have no MapLibre map to hand out.
        app.getMap = () => null;
        await openAgain();
        assert.match(hint() ?? "", /Only the MapLibre renderer draws moving lines/);
      });

      it("offers no choice on the 3D globe, which draws no arrows either", async () => {
        await openDataset("arrows:wind_u_10m");
        await choose("lines");
        useAppStore.getState().setPrimaryRenderer("cesium");
        assert.equal(isShown(motionBox()), false);
        useAppStore.getState().setPrimaryRenderer("mapbox");
        assert.equal(isShown(motionBox()), true);
      });
    });

    it("adds no arrows on the 3D globe, which draws none", async () => {
      await openDataset("arrows:wind_u_10m");
      await sliderText("Lead time");
      assert.equal(button("Add to map").disabled, false);
      useAppStore.getState().setPrimaryRenderer("cesium");
      assert.equal(button("Add to map").disabled, true);
      assert.match(container.textContent ?? "", /The 3D globe cannot draw arrows/);
      await choose("temperature_2m");
      await sliderText("Statistic");
      assert.equal(button("Add to map").disabled, false);
    });

    it("takes a map that is elsewhere to the data", async () => {
      await openDataset("arrows:wind_u_10m");
      maps.current.jumpTo({ center: [100, 10], zoom: 6 });
      const id = await add();
      assert.deepEqual(maps.current.getCenter(), { lng: 0.5, lat: 0.5 });
      assert.deepEqual(speeds(id), [5]);
    });

    it("says so when the view has no wind, and leaves the map where it was", async () => {
      await openDataset("arrows:wind_u_10m");
      maps.current.jumpTo({ center: [100, 10], zoom: 6 });
      await sliderText("Forecast run", "back");
      await sliderText("Lead time", true);
      button("Add to map").click();
      await until(
        () => /The dataset has no data in this view/.test(container.textContent ?? ""),
        "no message",
      );
      assert.equal(layers().length, 0);
      assert.deepEqual(maps.current.getCenter(), { lng: 100, lat: 10 });
    });

    it("goes on for a saved layer without the panel, and says when its wind is gone", async () => {
      await openDataset("temperature_2m");
      maplibreDynamicalPlugin.deactivate?.(app);
      const empty = { type: "FeatureCollection" as const, features: [] };
      const slice = { init_time: 21600000, lead_time: 0 };
      const wind = { dataset: "weather", variable: "wind_u_10m", slice };
      const ids = [
        wind,
        { ...wind, slice: { ...slice, lead_time: 7200 } },
        { ...wind, variable: "wind_u_100m" },
        { ...wind, dataset: "closed" },
      ].map((dynamicalArrows) =>
        useAppStore.getState().addGeoJsonLayer("Saved", empty, undefined, null, {
          metadata: { dynamicalArrows },
        }),
      );
      const stop = followDynamicalArrows({});
      try {
        await until(() => speeds(ids[0]).join() === "5", "the saved layer got no arrows");
        const errors = () => ids.map((id) => layer(id).connection?.lastError ?? null);
        await until(() => errors().filter(Boolean).length === 3, "not every error was shown");
        const gone = "dynamical.org no longer lists the data for these arrows.";
        assert.deepEqual(errors(), [
          null,
          "The archive no longer has the step this layer shows. Add the layer again from the Dynamical panel.",
          gone,
          gone,
        ]);
      } finally {
        stop();
      }
    });
  });
});
