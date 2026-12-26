import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore } from "../packages/core/src/index";
import { teardownZarrControl } from "../packages/plugins/src/plugins/components/zarr";
import {
  __setComponentsModuleLoaderForTests,
  type ComponentsModules,
} from "../packages/plugins/src/plugins/maplibre-components";
import { maplibreDynamicalPlugin } from "../packages/plugins/src/plugins/maplibre-dynamical";
import {
  __resetIcechunkRepositoriesForTests,
  repositoryKey,
  shareRepositoryOpen,
} from "../packages/plugins/src/plugins/stac-icechunk";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

type ClickListener = (event: { lngLat: { lng: number; lat: number } }) => void;

/** A map stub with what the pick and the point marker touch, recording both. */
function fakeMap() {
  const clicks = new Set<ClickListener>();
  const sources = new Map<string, { data: unknown }>();
  const layers = new Set<string>();
  const canvas = { style: { cursor: "" } };
  return {
    getContainer: () => ({ clientWidth: 1024, clientHeight: 512 }),
    clicks,
    sources,
    layers,
    canvas,
    getCanvas: () => canvas,
    isStyleLoaded: () => true,
    on: () => {},
    once: (type: string, listener: ClickListener) => {
      if (type === "click") clicks.add(listener);
    },
    off: (type: string, listener: ClickListener) => {
      if (type === "click") clicks.delete(listener);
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
    .replace('"size":2,"extent":[0,1]', '"size":4,"extent":[0,270]')
    .replaceAll('"latitude"', '"y"')
    .replaceAll('"longitude"', '"x"'),
) as typeof collection;

/** An archive in memory, each array uncompressed in one chunk. */
function archive() {
  const files = new Map<string, Uint8Array>();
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
    get: async (key: string) => files.get(key),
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
      exportTextFile: async (name: string, text: string) => void exported.push({ name, text }),
    } as unknown as GeoLibreAppAPI;
    maplibreDynamicalPlugin.activate(app);

    restore = () => {
      maplibreDynamicalPlugin.deactivate?.(app);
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
    files.variable("temperature_2m", [2, 2, 2, 2, columns], "degree_Celsius", (at) => {
      return at[3] + at[4];
    });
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
    for (const value of [dataset.id, variable]) {
      const option = await found(() => container.querySelector(`option[value="${value}"]`));
      option.setAttribute("selected", "");
      const select = option.closest("select");
      assert.ok(select);
      select.dispatchEvent(new window.Event("change"));
    }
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

  /** What a slider says, after a step to the right when asked for. */
  const sliderText = async (axis: string, next = false): Promise<string | null | undefined> => {
    await found(() => container.querySelector(`input[aria-label="${axis}"]`));
    if (next) {
      const nextButton = container.querySelector(`button[aria-label="Next ${axis}"]`);
      assert.ok(nextButton instanceof window.HTMLButtonElement, `missing Next ${axis} button`);
      nextButton.click();
    }
    return container.querySelector(`[data-axis-value="${axis}"]`)?.textContent;
  };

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
    // WeatherNext 2 has one, which says no more than that; WeatherNext 3 has none.
    files.group("spatial_ref", {
      crs_wkt:
        'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
        'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
    });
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
    await sliderText("Statistic");
    const buttons = Array.from(container.querySelectorAll("button"));
    buttons.find((button) => button.textContent === "Add to map")?.click();
    await found(() => (drawn.length > 0 ? container : null));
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
});
