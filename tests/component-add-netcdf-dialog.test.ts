import { fireEvent, mockFetch, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import { createElement } from "react";
import type { GeoLibreAppAPI } from "@geolibre/plugins";

const { AddNetcdfDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/AddNetcdfDialog");
type Services =
  import("../apps/geolibre-desktop/src/components/layout/AddNetcdfDialog").AddNetcdfServices;
type CloudOptions = Parameters<Services["addCloudNetcdfLayer"]>[1];

// The first load pulls in the kerchunk reader on demand, which can take well
// over Testing Library's 1 s default on a busy CI runner.
const LOAD_TIMEOUT = { timeout: 10_000 };

const KERCHUNK_URL = "https://data.example.com/air.kerchunk.json";

/** A kerchunk reference with one 3-D variable and a 1-D coordinate array. */
const KERCHUNK = {
  version: 1,
  refs: {
    ".zgroup": '{"zarr_format":2}',
    "air/.zarray": JSON.stringify({
      shape: [4, 73, 144],
      chunks: [1, 73, 144],
      dtype: "<f4",
      zarr_format: 2,
    }),
    "air/.zattrs": JSON.stringify({ _ARRAY_DIMENSIONS: ["time", "lat", "lon"] }),
    "lat/.zarray": JSON.stringify({ shape: [73], chunks: [73], dtype: "<f4", zarr_format: 2 }),
  },
};

/** Fake readers and layer helper that record what the dialog asked for. */
function fakeServices(overrides: Partial<Services> = {}) {
  const added: CloudOptions[] = [];
  const services: Services = {
    addCloudNetcdfLayer: async (_app, options) => {
      added.push(options);
    },
    openRemoteNetcdfFile: async () => {
      throw new Error("not used");
    },
    openLocalNetcdf: async () => {
      throw new Error("not used");
    },
    openLocalDataFile: async () => null,
    ...overrides,
  };
  return { services, added };
}

const fitted: unknown[] = [];
const appApi = { fitBounds: (bounds: unknown) => fitted.push(bounds) } as unknown as GeoLibreAppAPI;
afterEach(() => {
  fitted.length = 0;
});

function renderDialog(services: Services, api = appApi) {
  let open = true;
  render(
    createElement(AddNetcdfDialog, {
      open: true,
      appApi: api,
      onOpenChange: (next: boolean) => (open = next),
      services,
    }),
  );
  return () => open;
}

const text = () => document.body.textContent ?? "";

function useCloudSource(url: string) {
  fireEvent.change(screen.getByLabelText("Source"), { target: { value: "url" } });
  fireEvent.change(screen.getByLabelText("Kerchunk reference or NetCDF/HDF file URL"), {
    target: { value: url },
  });
  fireEvent.click(screen.getByRole("button", { name: "Load variables" }));
}

/**
 * A remote cube of three bands, covering the world.
 *
 * @param onRead - Runs as a band's pixels arrive, before a layer is made of them.
 * @returns The dialog's services, and how often the cube was closed.
 */
function fakeCube(t: TestContext, onRead = () => {}) {
  // happy-dom has no 2-D canvas, which the layer's image is encoded with.
  t.mock.method(HTMLCanvasElement.prototype, "getContext", () => ({ putImageData() {} }));
  let closed = 0;
  const { services } = fakeServices({
    openRemoteNetcdfFile: async () => ({
      variables: [{ name: "reflectance", dims: ["band", "lat", "lon"], shape: [3, 2, 2] }],
      listAxes: async () => [{ name: "band", size: 3, values: [0, 1, 2] }],
      readGrid: async () => {
        onRead();
        return {
          ny: 2,
          nx: 2,
          values: new Float32Array([1, 2, 3, 4]),
          lat: new Float32Array([45, -45]),
          lon: new Float32Array([-90, 90]),
          dataClim: [1, 4],
        };
      },
      readProfile: async () => {
        throw new Error("not used");
      },
      close: () => {
        closed += 1;
      },
    }),
  });
  return { services, closed: () => closed };
}

describe("AddNetcdfDialog", () => {
  it("lists a kerchunk reference's variables and adds one slice with the chosen limits", async () => {
    let fetches = 0;
    mockFetch(async () => {
      fetches += 1;
      return new Response(JSON.stringify(KERCHUNK), { status: 200 });
    });
    const { services, added } = fakeServices();
    const isOpen = renderDialog(services);
    useCloudSource(KERCHUNK_URL);
    await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
    assert.equal((screen.getByLabelText("Variable") as HTMLSelectElement).value, "air");

    fireEvent.change(screen.getByLabelText("time index"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Color min (optional)"), { target: { value: "230" } });
    fireEvent.change(screen.getByLabelText("Color max (optional)"), { target: { value: "310" } });
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));
    const options = added[0]!;
    assert.equal(options.url, KERCHUNK_URL);
    assert.equal(options.variable, "air");
    assert.deepEqual(options.selector, { time: { selected: 2, type: "index" } });
    assert.deepEqual(options.clim, [230, 310]);
    assert.equal(options.colormap, "viridis");
    // The reference fetched for listing is handed over rather than fetched again.
    assert.equal(fetches, 1);
    assert.equal(options.refs?.["air/.zarray"], KERCHUNK.refs["air/.zarray"]);
    await waitFor(() => assert.equal(isOpen(), false));
  });

  it("ignores color limits that do not form a range", async () => {
    mockFetch(async () => new Response(JSON.stringify(KERCHUNK), { status: 200 }));
    const { services, added } = fakeServices();
    renderDialog(services);
    useCloudSource(KERCHUNK_URL);
    await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
    fireEvent.change(screen.getByLabelText("Color min (optional)"), { target: { value: "300" } });
    fireEvent.change(screen.getByLabelText("Color max (optional)"), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));
    assert.equal(added[0]!.clim, undefined);
  });

  it("reports a reference that cannot be fetched or has nothing to render", async () => {
    mockFetch(async () => new Response("missing", { status: 404 }));
    renderDialog(fakeServices().services);
    useCloudSource(KERCHUNK_URL);
    await waitFor(
      () => assert.ok(text().includes("Failed to fetch kerchunk reference: HTTP 404")),
      LOAD_TIMEOUT,
    );

    mockFetch(
      async () =>
        new Response(
          JSON.stringify({ version: 1, refs: { "lat/.zarray": KERCHUNK.refs["lat/.zarray"] } }),
          {
            status: 200,
          },
        ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Load variables" }));
    await waitFor(
      () => assert.ok(text().includes("No renderable (2-D or higher) variables found")),
      LOAD_TIMEOUT,
    );
    assert.equal(screen.getByRole("button", { name: "Add layer" }).hasAttribute("disabled"), true);
  });

  it("gives up on a remote file still opening once the dialog moves on or closes", async () => {
    const signals: AbortSignal[] = [];
    const { services } = fakeServices({
      openRemoteNetcdfFile: (_url, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          assert.ok(signal);
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("open cancelled")));
        }),
    });
    const isOpen = renderDialog(services);
    useCloudSource("https://data.example.com/sst.nc");
    await waitFor(() => assert.equal(signals.length, 1));
    assert.equal(signals[0]!.aborted, false);

    // Another URL: the first file's worker would otherwise go on downloading it.
    useCloudSource("https://data.example.com/wind.nc");
    await waitFor(() => assert.equal(signals.length, 2));
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      [true, false],
    );
    // The open that was given up on is not an error to report.
    assert.ok(!text().includes("open cancelled"));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(signals[1]!.aborted, true);
    assert.equal(isOpen(), false);
  });

  it("gives up on a remote file still opening when the dialog unmounts", async () => {
    const signals: AbortSignal[] = [];
    const { services } = fakeServices({
      openRemoteNetcdfFile: (_url, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          assert.ok(signal);
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("open cancelled")));
        }),
    });
    const { unmount } = render(
      createElement(AddNetcdfDialog, { open: true, appApi, onOpenChange: () => {}, services }),
    );
    useCloudSource("https://data.example.com/sst.nc");
    await waitFor(() => assert.equal(signals.length, 1));
    assert.equal(signals[0]!.aborted, false);

    // A layout switch across the mobile breakpoint remounts the dialog without
    // closing it, and the old download must not go on.
    unmount();
    assert.equal(signals[0]!.aborted, true);
  });

  it("adds a cube's band as an image and keeps the file open for its spectra", async (t) => {
    const { services, closed } = fakeCube(t);
    renderDialog(services);
    useCloudSource("https://data.example.com/cube.nc");
    await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(useAppStore.getState().layers.length, 1));
    assert.equal(useAppStore.getState().layers[0]!.name, "cube.nc - reflectance");
    assert.equal(closed(), 0);
  });

  for (const [mode, kind] of [
    ["single", "single-band"],
    ["rgb", "RGB"],
  ]) {
    it(`adds no layer when the dialog unmounts before a cube's ${kind} image is ready`, async (t) => {
      const { services, closed } = fakeCube(t, () => unmount());
      const { unmount } = render(
        createElement(AddNetcdfDialog, { open: true, appApi, onOpenChange: () => {}, services }),
      );
      useCloudSource("https://data.example.com/cube.nc");
      await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
      fireEvent.change(screen.getByLabelText("Band combination"), { target: { value: mode } });
      fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
      // Unmounting closes the file, so a layer could never read a spectrum from it.
      await waitFor(() => assert.equal(closed(), 1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(useAppStore.getState().layers.length, 0);
    });

    for (const [map, crs, mercatorRows, north] of [
      ["the default map", null, true, 85.0511287798066],
      ["a map in another Mercator CRS", { id: "EPSG:3395" }, true, 85.0511287798066],
      ["a plate carrée map", { id: "earth-cylindrical" }, false, 90],
    ] as const) {
      it(`spaces a ${kind} image's rows for ${map}`, async (t) => {
        const { services } = fakeCube(t);
        renderDialog(services, { ...appApi, getMapCrs: () => crs } as unknown as GeoLibreAppAPI);
        useCloudSource("https://data.example.com/cube.nc");
        await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
        fireEvent.change(screen.getByLabelText("Band combination"), { target: { value: mode } });
        fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
        await waitFor(() => assert.equal(useAppStore.getState().layers.length, 1));
        const { metadata, source } = useAppStore.getState().layers[0]!;
        assert.equal(metadata.mercatorRows, mercatorRows);
        assert.deepEqual((source.coordinates as number[][])[0], [-180, north]);
      });
    }
  }

  it("adds a local file's time series as a Zarr layer that keeps the time axis", async () => {
    let closed = 0;
    const builds: unknown[] = [];
    const localFile = {
      listVariables: () => [
        { name: "t2m", dims: ["time", "lat", "lon"], shape: [3, 10, 20], units: "K" },
      ],
      listAxes: () => [{ name: "time", size: 3, values: [0, 6, 12] }],
      buildLayerRefs: (variable: string, selector: unknown, options: unknown) => {
        builds.push({ variable, selector, options });
        return {
          refs: { "t2m/.zarray": "{}" },
          variable,
          bounds: [-10, 40, 10, 50] as [number, number, number, number],
          clim: [260, 300] as [number, number],
          selector: { time: 0 },
        };
      },
      close: () => {
        closed += 1;
      },
    };
    const { services, added } = fakeServices({
      openLocalDataFile: (async () => ({
        data: new ArrayBuffer(8),
        path: "/data/era5.nc",
      })) as Services["openLocalDataFile"],
      openLocalNetcdf: (async () => localFile) as unknown as Services["openLocalNetcdf"],
    });
    renderDialog(services);
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    await waitFor(() => assert.ok(text().includes("Found 1 variable.")), LOAD_TIMEOUT);
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));
    assert.deepEqual(builds[0], {
      variable: "t2m",
      selector: { time: 0 },
      options: { keepAxis: "time" },
    });
    assert.equal(added[0]!.url, "local:era5.nc");
    assert.deepEqual(added[0]!.clim, [260, 300]);
    assert.deepEqual(added[0]!.bounds, [-10, 40, 10, 50]);
    assert.deepEqual(fitted, [[-10, 40, 10, 50]]);
    // The refs are self-contained, so the file is released once the layer is added.
    assert.equal(closed, 1);
    // The form resets for the next file.
    assert.ok(!text().includes("/data/era5.nc"));
  });

  it("reports a local file without renderable variables", async () => {
    const { services } = fakeServices({
      openLocalDataFile: (async () => ({
        data: new ArrayBuffer(8),
        path: "/data/empty.nc",
      })) as Services["openLocalDataFile"],
      openLocalNetcdf: (async () => ({
        listVariables: () => [],
        close: () => {},
      })) as unknown as Services["openLocalNetcdf"],
    });
    renderDialog(services);
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    await waitFor(() =>
      assert.ok(text().includes("No renderable (2-D or higher) variables found in the file.")),
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });
});
