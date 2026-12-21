import { act, cleanup, render, screen, fireEvent, useAppStore, i18n, waitFor } from "./helpers/dom";
import { setSidecarFetch } from "@geolibre/processing";
import { MAX_CLIENT_VECTOR_BYTES } from "../apps/geolibre-desktop/src/lib/client-raster-inputs";
import { geojsonLayer } from "./helpers/layer-fixtures";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createElement } from "react";

const { RasterToolsDialog } =
  await import("../apps/geolibre-desktop/src/components/processing/RasterToolsDialog");

describe("Raster tools browser inputs", () => {
  it("rejects an oversized GeoJSON file before reading its bytes", async () => {
    let reads = 0;
    mock.method(HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
      Object.defineProperty(this, "files", {
        configurable: true,
        value: [
          {
            name: "large.geojson",
            size: MAX_CLIENT_VECTOR_BYTES + 1,
            arrayBuffer: async () => {
              reads += 1;
              return new ArrayBuffer(0);
            },
          },
        ],
      });
      this.dispatchEvent(new Event("change"));
    });
    try {
      useAppStore.getState().setRasterToolOpen("interpolate");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      fireEvent.click(screen.getByTitle(i18n.t("processing.filePicker.chooseInputFile")));
      await screen.findByText(i18n.t("toolbar.rasterTool.vectorMemoryLimit", { limit: 32 }));
      assert.equal(reads, 0);
      assert.equal((document.getElementById("raster-input") as HTMLInputElement).value, "");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("drops a primary file read after changing tools", async () => {
    const pending = Promise.withResolvers<ArrayBuffer>();
    mock.method(HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
      Object.defineProperty(this, "files", {
        configurable: true,
        value: [{ name: "points.geojson", arrayBuffer: () => pending.promise }],
      });
      this.dispatchEvent(new Event("change"));
    });
    try {
      useAppStore.getState().setRasterToolOpen("interpolate");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      fireEvent.click(screen.getByTitle(i18n.t("processing.filePicker.chooseInputFile")));
      fireEvent.click(screen.getByRole("button", { name: i18n.t("toolbar.rasterTool.sarDb") }));
      await screen.findByText(i18n.t("toolbar.rasterTool.clientOnlyHint"));
      await act(async () => pending.resolve(new ArrayBuffer(8)));
      assert.equal((document.getElementById("raster-input") as HTMLInputElement).value, "");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("keeps the newest primary file when reads finish out of order", async () => {
    const reads: ReturnType<typeof Promise.withResolvers<ArrayBuffer>>[] = [];
    mock.method(HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
      const pending = Promise.withResolvers<ArrayBuffer>();
      reads.push(pending);
      Object.defineProperty(this, "files", {
        configurable: true,
        value: [{ name: `${reads.length}.tif`, arrayBuffer: () => pending.promise }],
      });
      this.dispatchEvent(new Event("change"));
    });
    try {
      useAppStore.getState().setRasterToolOpen("sar-db");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      fireEvent.click(screen.getByTitle(i18n.t("processing.filePicker.chooseInputFile")));
      fireEvent.click(screen.getByTitle(i18n.t("processing.filePicker.chooseInputFile")));
      assert.equal(reads.length, 2);
      await act(async () => reads[1].resolve(new ArrayBuffer(8)));
      assert.equal((document.getElementById("raster-input") as HTMLInputElement).value, "2.tif");
      await act(async () => reads[0].resolve(new ArrayBuffer(8)));
      assert.equal((document.getElementById("raster-input") as HTMLInputElement).value, "2.tif");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("tracks a dispatched sidecar job to completion after permission is revoked", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useAppStore.getState().resetAppCapabilities();
    useAppStore.setState({ processingHistory: [] });
    let started = 0;
    let polled = 0;
    const job = {
      id: "raster-permission-job",
      tool_id: "hillshade",
      status: "running",
      messages: [],
      outputs: {},
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    };
    setSidecarFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/raster/status"))
        return Response.json({ available: true, message: "Runtime available" });
      if (url.endsWith("/raster/run")) {
        started += 1;
        return Response.json(job);
      }
      if (url.endsWith(`/conversion/jobs/${job.id}`)) {
        polled += 1;
        return Response.json({ ...job, status: "succeeded" });
      }
      throw new Error(`Unexpected sidecar request ${url}`);
    });
    try {
      useAppStore.getState().setRasterToolOpen("hillshade");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      await waitFor(() =>
        assert.equal(
          (screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled,
          false,
        ),
      );
      const input = document.getElementById("raster-input") as HTMLInputElement;
      const output = document.getElementById("raster-output") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "/tmp/input.tif" } });
      fireEvent.change(output, { target: { value: "/tmp/output.tif" } });
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => assert.equal(started, 1));
      await screen.findByText("running");
      act(() => useAppStore.getState().revokeAppPrivilege("processing:sidecar"));
      assert.equal(
        (document.getElementById("raster-input") as HTMLInputElement).value,
        "/tmp/input.tif",
      );
      assert.equal(
        (document.getElementById("raster-output") as HTMLInputElement).value,
        "/tmp/output.tif",
      );
      await waitFor(
        () => assert.equal(useAppStore.getState().processingHistory[0]?.status, "success"),
        { timeout: 4000 },
      );
      assert.equal(polled, 1);
      assert.equal(started, 1);
      assert.equal(
        (screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled,
        true,
      );
    } finally {
      cleanup();
      setSidecarFetch(null);
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      useAppStore.getState().resetAppCapabilities();
    }
  });
  it("offers only local GeoTIFF layers to the sidecar and submits their paths (#4240)", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useAppStore.getState().resetAppCapabilities();
    const requests: { input_path: string; parameters: Record<string, unknown> }[] = [];
    setSidecarFetch(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/raster/status"))
        return Response.json({ available: true, message: "Runtime available" });
      if (url.endsWith("/raster/run")) {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({
          id: "raster-local-job",
          tool_id: "raster-calc",
          status: "running",
          messages: [],
          outputs: {},
          created_at: "2026-01-01",
          updated_at: "2026-01-01",
        });
      }
      return Response.json({ id: "raster-local-job", status: "running", messages: [] });
    });
    try {
      const raster = (id: string, metadata: Record<string, unknown>) =>
        geojsonLayer({
          id,
          name: id,
          type: "cog",
          source: { type: "cog", url: `https://example.com/${id}.tif` },
          geojson: undefined,
          metadata,
        });
      useAppStore.setState({
        layers: [
          raster("remote", {}),
          raster("red", { localFilePath: "/data/red.tif" }),
          raster("nir", { localFilePath: "/data/nir.TIFF" }),
        ],
      });
      useAppStore.getState().setRasterToolOpen("raster-calc");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      await waitFor(() =>
        assert.equal(
          (
            screen.getByRole("option", {
              name: i18n.t("toolbar.rasterTool.engineSidecar"),
            }) as HTMLOptionElement
          ).selected,
          true,
        ),
      );

      const primary = (await screen.findByLabelText(
        i18n.t("toolbar.rasterTool.useAddedLayer"),
      )) as HTMLSelectElement;
      const bPick = screen.getByLabelText(
        i18n.t("toolbar.rasterTool.useAddedLayerFor", { label: "Raster B (optional)" }),
      ) as HTMLSelectElement;
      for (const select of [primary, bPick]) {
        assert.deepEqual(
          Array.from(select.options)
            .slice(1)
            .map((o) => o.value),
          ["red", "nir"],
        );
      }
      fireEvent.change(primary, { target: { value: "red" } });
      fireEvent.change(bPick, { target: { value: "nir" } });
      assert.equal(
        (document.getElementById("raster-input") as HTMLInputElement).value,
        "/data/red.tif",
      );
      fireEvent.change(document.getElementById("raster-output") as HTMLInputElement, {
        target: { value: "/data/out.tif" },
      });
      fireEvent.change(document.getElementById("expression") as HTMLInputElement, {
        target: { value: "A - B" },
      });
      await waitFor(() =>
        assert.equal(
          (screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled,
          false,
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => assert.equal(requests.length, 1));
      assert.equal(requests[0].input_path, "/data/red.tif");
      assert.equal(requests[0].parameters.b_path, "/data/nir.TIFF");
    } finally {
      cleanup();
      setSidecarFetch(null);
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      useAppStore.getState().resetAppCapabilities();
    }
  });
  it("sends the spectral index's reflectance scale and offset to the sidecar", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useAppStore.getState().resetAppCapabilities();
    useAppStore.setState({ processingHistory: [] });
    const requests: { tool_id: string; parameters: Record<string, unknown> }[] = [];
    setSidecarFetch(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/raster/status"))
        return Response.json({ available: true, message: "Runtime available" });
      if (url.endsWith("/raster/run")) {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({
          id: "raster-spectral-job",
          tool_id: "spectral-index",
          status: "succeeded",
          messages: [],
          outputs: {},
          created_at: "2026-01-01",
          updated_at: "2026-01-01",
        });
      }
      throw new Error(`Unexpected sidecar request ${url}`);
    });
    try {
      useAppStore.getState().setRasterToolOpen("spectral-index");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      await waitFor(() =>
        assert.equal(
          (screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled,
          false,
        ),
      );
      const offset = document.getElementById("offset") as HTMLInputElement;
      assert.equal(offset.value, "0");
      fireEvent.change(document.getElementById("raster-input") as HTMLInputElement, {
        target: { value: "/tmp/s2.tif" },
      });
      fireEvent.change(document.getElementById("raster-output") as HTMLInputElement, {
        target: { value: "/tmp/ndvi.tif" },
      });
      // Raw Sentinel-2 at processing baseline 04.00 or later.
      fireEvent.change(document.getElementById("scale") as HTMLInputElement, {
        target: { value: "0.0001" },
      });
      fireEvent.change(offset, { target: { value: "-0.1" } });
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => assert.equal(requests.length, 1));
      assert.equal(requests[0].tool_id, "spectral-index");
      assert.equal(requests[0].parameters.offset, -0.1);
      assert.equal(
        requests[0].parameters.expression,
        "((0.0001 * A4 - 0.1) - (0.0001 * A3 - 0.1)) / ((0.0001 * A4 - 0.1) + (0.0001 * A3 - 0.1))",
      );
      // The conversion masks zero fill on the sidecar as it does in the browser.
      assert.equal(requests[0].parameters.mask_zero_fill, true);
      // History keeps the form values, not the compiled expression, so Edit &
      // re-run restores the offset.
      await waitFor(() =>
        assert.equal(useAppStore.getState().processingHistory[0]?.status, "success"),
      );
      const recorded = useAppStore.getState().processingHistory[0].parameters;
      assert.equal(recorded.offset, -0.1);
      assert.equal(recorded.expression, undefined);
      // Back at scale 1 and offset 0, the request carries no mask, as before.
      fireEvent.change(document.getElementById("scale") as HTMLInputElement, {
        target: { value: "1" },
      });
      fireEvent.change(offset, { target: { value: "0" } });
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => assert.equal(requests.length, 2));
      assert.equal(requests[1].parameters.expression, "(A4 - A3) / (A4 + A3)");
      assert.equal("mask_zero_fill" in requests[1].parameters, false);
    } finally {
      cleanup();
      setSidecarFetch(null);
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      useAppStore.getState().resetAppCapabilities();
    }
  });
  it("keeps sidecar execution disabled when switching from SAR to a classic tool without permission", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useAppStore.getState().revokeAppPrivilege("processing:sidecar");
    try {
      useAppStore.getState().setRasterToolOpen("sar-db");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      fireEvent.click(
        await screen.findByRole("button", { name: i18n.t("toolbar.rasterTool.reproject") }),
      );
      const option = await screen.findByRole("option", {
        name: i18n.t("toolbar.rasterTool.engineSidecar"),
      });
      assert.equal((option as HTMLOptionElement).disabled, true);
      await waitFor(() =>
        assert.equal(
          (
            screen.getByRole("option", {
              name: i18n.t("toolbar.rasterTool.engineClient"),
            }) as HTMLOptionElement
          ).selected,
          true,
        ),
      );
      assert.equal(
        screen.queryByRole("button", { name: i18n.t("toolbar.rasterTool.startServer") }),
        null,
      );
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      useAppStore.getState().resetAppCapabilities();
    }
  });
  it("fills Raster B from a raster layer on the map (#4237)", async () => {
    const fetched: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      fetched.push(String(url));
      return new Response(new Uint8Array(8));
    });
    try {
      const raster = (id: string, name: string) =>
        geojsonLayer({
          id,
          name,
          type: "cog",
          source: { type: "cog", url: `https://example.com/${id}.tif` },
          geojson: undefined,
        });
      useAppStore.setState({ layers: [raster("red", "Red band"), raster("nir", "NIR band")] });
      useAppStore.getState().setRasterToolOpen("raster-calc");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));

      const bLabel = i18n.t("toolbar.rasterTool.useAddedLayerFor", {
        label: "Raster B (optional)",
      });
      const bPick = (await screen.findByLabelText(bLabel)) as HTMLSelectElement;
      assert.deepEqual(
        Array.from(bPick.options)
          .slice(1)
          .map((o) => o.textContent),
        ["Red band", "NIR band"],
      );
      fireEvent.change(bPick, { target: { value: "nir" } });
      await waitFor(() =>
        assert.equal((document.getElementById("b_path") as HTMLInputElement).value, "NIR band"),
      );
      assert.deepEqual(fetched, ["https://example.com/nir.tif"]);
      assert.equal((document.getElementById("c_path") as HTMLInputElement).value, "");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("keeps the newest Raster B file when an older read finishes first", async () => {
    const reads: ReturnType<typeof Promise.withResolvers<ArrayBuffer>>[] = [];
    mock.method(HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
      const pending = Promise.withResolvers<ArrayBuffer>();
      reads.push(pending);
      Object.defineProperty(this, "files", {
        configurable: true,
        value: [{ name: `b${reads.length}.tif`, arrayBuffer: () => pending.promise }],
      });
      this.dispatchEvent(new Event("change"));
    });
    try {
      useAppStore.getState().setRasterToolOpen("raster-calc");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      await screen.findByLabelText(/Raster B/);
      const pickB = () =>
        fireEvent.click(screen.getAllByTitle(i18n.t("processing.filePicker.chooseFile"))[0]);
      pickB();
      pickB();
      assert.equal(reads.length, 2);
      await act(async () => reads[0].resolve(new ArrayBuffer(8)));
      await act(async () => reads[1].resolve(new ArrayBuffer(8)));
      assert.equal((document.getElementById("b_path") as HTMLInputElement).value, "b2.tif");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("drops the previous Raster B when a replacement layer fails to load", async () => {
    mock.method(globalThis, "fetch", async (url: string) =>
      String(url).includes("broken")
        ? new Response("nope", { status: 500 })
        : new Response(new Uint8Array(8)),
    );
    try {
      const raster = (id: string) =>
        geojsonLayer({
          id,
          name: id,
          type: "cog",
          source: { type: "cog", url: `https://example.com/${id}.tif` },
          geojson: undefined,
        });
      useAppStore.setState({ layers: [raster("nir"), raster("broken")] });
      useAppStore.getState().setRasterToolOpen("raster-calc");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      const bPick = await screen.findByLabelText(
        i18n.t("toolbar.rasterTool.useAddedLayerFor", { label: "Raster B (optional)" }),
      );
      const bValue = () => (document.getElementById("b_path") as HTMLInputElement).value;
      fireEvent.change(bPick, { target: { value: "nir" } });
      await waitFor(() => assert.equal(bValue(), "nir"));
      fireEvent.change(bPick, { target: { value: "broken" } });
      await screen.findByText("HTTP 500");
      assert.equal(bValue(), "");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("keeps Run disabled while a Raster B layer is still loading", async () => {
    const pending = Promise.withResolvers<Response>();
    mock.method(globalThis, "fetch", async (url: string) =>
      String(url).includes("nir") ? pending.promise : new Response(new Uint8Array(8)),
    );
    try {
      const raster = (id: string, name: string) =>
        geojsonLayer({
          id,
          name,
          type: "cog",
          source: { type: "cog", url: `https://example.com/${id}.tif` },
          geojson: undefined,
        });
      useAppStore.setState({ layers: [raster("red", "Red band"), raster("nir", "NIR band")] });
      useAppStore.getState().setRasterToolOpen("raster-calc");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      const run = () => screen.getByRole("button", { name: "Run" }) as HTMLButtonElement;

      fireEvent.change(await screen.findByLabelText(i18n.t("toolbar.rasterTool.useAddedLayer")), {
        target: { value: "red" },
      });
      await waitFor(() => assert.equal(run().disabled, false));

      const bLabel = i18n.t("toolbar.rasterTool.useAddedLayerFor", {
        label: "Raster B (optional)",
      });
      fireEvent.change(screen.getByLabelText(bLabel), { target: { value: "nir" } });
      await waitFor(() => assert.equal(run().disabled, true));

      await act(async () => pending.resolve(new Response(new Uint8Array(8))));
      await waitFor(() => assert.equal(run().disabled, false));
      assert.equal((document.getElementById("b_path") as HTMLInputElement).value, "NIR band");
    } finally {
      cleanup();
      mock.restoreAll();
    }
  });
  it("fills a clip mask from a vector layer on the map", async () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({
          id: "aoi",
          name: "Study area",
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
        }),
      ],
    });
    useAppStore.getState().setRasterToolOpen("clip-mask");
    render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
    const pick = (await screen.findByLabelText(
      i18n.t("toolbar.rasterTool.useAddedLayerFor", { label: "Mask layer" }),
    )) as HTMLSelectElement;
    fireEvent.change(pick, { target: { value: "aoi" } });
    await waitFor(() =>
      assert.equal((document.getElementById("mask_path") as HTMLInputElement).value, "Study area"),
    );
  });
  it("asks for GeoJSON zones alongside a GeoTIFF raster", async () => {
    useAppStore.getState().setRasterToolOpen("zonal");
    render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
    assert.ok(await screen.findByPlaceholderText(i18n.t("toolbar.rasterTool.chooseGeoJson")));
    assert.ok(screen.getByPlaceholderText(i18n.t("toolbar.rasterTool.chooseGeoTiff")));
  });
  it("uses a GeoJSON input for interpolation and resets to a raster input for SAR", async () => {
    useAppStore.getState().setRasterToolOpen("interpolate");
    render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));

    const input = await screen.findByPlaceholderText(i18n.t("toolbar.rasterTool.chooseGeoJson"));
    assert.equal((input as HTMLInputElement).readOnly, true);
    const client = screen.getByRole("option", { name: i18n.t("toolbar.rasterTool.engineClient") });
    assert.equal((client as HTMLOptionElement).selected, true);
    assert.equal((screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled, true);

    fireEvent.click(screen.getByRole("button", { name: i18n.t("toolbar.rasterTool.sarDb") }));
    await screen.findByText(i18n.t("toolbar.rasterTool.clientOnlyHint"));
    await waitFor(() =>
      assert.equal(screen.queryByPlaceholderText(i18n.t("toolbar.rasterTool.chooseGeoJson")), null),
    );
    assert.ok(screen.getByPlaceholderText(i18n.t("toolbar.rasterTool.chooseGeoTiff")));
    assert.equal(
      screen.queryByRole("option", { name: i18n.t("toolbar.rasterTool.engineSidecar") }),
      null,
    );
    assert.equal((screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled, true);
  });

  it("runs the compute on a worker with progress and a Cancel button", async () => {
    // A worker the test drives: it records the posted run and answers only
    // when told to, so the dialog's in-flight state can be inspected.
    const workers: ControlledWorker[] = [];
    class ControlledWorker {
      listeners = new Map<string, (event: { data: unknown }) => void>();
      posted: unknown[] = [];
      terminated = false;
      constructor() {
        workers.push(this);
      }
      addEventListener(type: string, listener: (event: { data: unknown }) => void) {
        this.listeners.set(type, listener);
      }
      removeEventListener() {}
      postMessage(message: unknown) {
        this.posted.push(message);
      }
      terminate() {
        this.terminated = true;
      }
      emit(data: unknown) {
        this.listeners.get("message")?.({ data });
      }
    }
    const originalWorker = globalThis.Worker;
    globalThis.Worker = ControlledWorker as unknown as typeof Worker;
    const footprint = new TextEncoder().encode(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { height: 20 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [0.0001, 0],
                  [0.0001, 0.0001],
                  [0, 0.0001],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      }),
    );
    mock.method(HTMLInputElement.prototype, "click", function (this: HTMLInputElement) {
      Object.defineProperty(this, "files", {
        configurable: true,
        value: [
          {
            name: "buildings.geojson",
            size: footprint.byteLength,
            arrayBuffer: async () => footprint.slice().buffer,
          },
        ],
      });
      this.dispatchEvent(new Event("change"));
    });
    try {
      useAppStore.getState().setRasterToolOpen("building-shadows");
      render(createElement(RasterToolsDialog, { mapControllerRef: { current: null } }));
      fireEvent.click(screen.getByTitle(i18n.t("processing.filePicker.chooseInputFile")));
      await waitFor(() =>
        assert.equal(
          (document.getElementById("raster-input") as HTMLInputElement).value,
          "buildings.geojson",
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => assert.equal(workers.length, 1));
      // The run is posted once the worker reports its module loaded.
      await act(async () => workers[0].emit({ type: "ready" }));
      assert.equal((workers[0].posted[0] as { toolId: string }).toolId, "building-shadows");
      assert.ok(await screen.findByText(i18n.t("toolbar.rasterTool.computingInBackground")));

      await act(async () =>
        workers[0].emit({
          type: "progress",
          progress: { stage: "sun-positions", done: 3, total: 12 },
        }),
      );
      assert.ok(
        screen.getByText(i18n.t("toolbar.rasterTool.progressSunPositions", { done: 3, total: 12 })),
      );
      const bar = screen.getByRole("progressbar");
      assert.equal(bar.getAttribute("aria-valuenow"), "25");
      assert.equal(
        bar.getAttribute("aria-label"),
        i18n.t("toolbar.rasterTool.progressSunPositions", { done: 3, total: 12 }),
      );

      fireEvent.click(screen.getByRole("button", { name: i18n.t("common.cancel") }));
      assert.ok(await screen.findByText(i18n.t("toolbar.rasterTool.cancelled")));
      assert.equal(workers[0].terminated, true);
      assert.equal(screen.queryByRole("progressbar"), null);
      assert.equal(screen.queryByRole("button", { name: i18n.t("common.cancel") }), null);
      assert.equal(
        (screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled,
        false,
      );
    } finally {
      cleanup();
      mock.restoreAll();
      if (originalWorker === undefined) delete (globalThis as { Worker?: typeof Worker }).Worker;
      else globalThis.Worker = originalWorker;
    }
  });
});
