import { act, fireEvent, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createElement } from "react";
import { MAP_DISPLAY_CRS_EVENT } from "@geolibre/core";
import type { FlyToCamera, MapEngine } from "@geolibre/map";

const { StatusBar } = await import("../apps/geolibre-desktop/src/components/layout/StatusBar");

interface FakeEngineOptions {
  center?: [number, number];
  zoom?: number;
  bearing?: number;
  pitch?: number;
  altitude?: number | null;
  terrainElevation?: number | null;
  mapCrs?: { id: string; code: string } | null;
  supportsOrientation?: boolean;
  isMorphing?: boolean;
}

function createFakeEngine(options: FakeEngineOptions = {}) {
  const flights: FlyToCamera[] = [];
  const state = {
    center: (options.center ?? [-0.12775, 51.507351]) as [number, number],
    zoom: options.zoom ?? 10,
    bearing: options.bearing ?? -15,
    pitch: options.pitch ?? 30,
    altitude: options.altitude === undefined ? 12_000 : options.altitude,
    terrainElevation: options.terrainElevation,
    supportsOrientation: options.supportsOrientation ?? true,
    isMorphing: options.isMorphing ?? false,
  };

  const engine = {
    readView: () => ({
      center: state.center,
      zoom: state.zoom,
      bearing: state.bearing,
      pitch: state.pitch,
    }),
    readCameraAltitude: () => state.altitude,
    ...(options.terrainElevation !== undefined
      ? { readTerrainElevation: () => state.terrainElevation ?? null }
      : {}),
    readProjection: () => "mercator",
    getMapCrs: () => options.mapCrs ?? null,
    supportsOrientation: () => state.supportsOrientation,
    isMorphing: () => state.isMorphing,
    flyTo: (camera: FlyToCamera) => {
      flights.push(camera);
    },
  } as unknown as MapEngine;

  useAppStore.setState({
    mapView: {
      center: state.center,
      zoom: state.zoom,
      bearing: state.bearing,
      pitch: state.pitch,
    },
    pointerCoords: [state.center[0], state.center[1]],
    cameraAltitude: state.altitude,
  });

  return { engine, flights, state };
}

function renderStatusBar(engine: MapEngine) {
  return render(
    createElement(StatusBar, {
      engineRef: { current: engine },
      onOpenDiagnostics: () => {},
    }),
  );
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe("StatusBar editable readout", () => {
  // The editor is fetched the first time it opens. The tests below find it loaded.
  before(async () => {
    const { unmount } = renderStatusBar(createFakeEngine().engine);
    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
    await screen.findByTestId("status-readout-editor");
    unmount();
  });

  it("opens the editor on click for each readout and preserves live readout inspection", () => {
    const { engine } = createFakeEngine();
    renderStatusBar(engine);

    const coordsBtn = screen.getByTestId("status-bar-edit-coords");
    const zoomBtn = screen.getByTestId("status-bar-edit-zoom");
    const altBtn = screen.getByTestId("status-bar-edit-altitude");
    const bearingBtn = screen.getByTestId("status-bar-edit-bearing");
    const pitchBtn = screen.getByTestId("status-bar-edit-pitch");

    assert.ok(coordsBtn.textContent?.includes("-0.12775, 51.50735"));
    assert.ok(zoomBtn.textContent?.includes("10.00"));
    assert.ok(altBtn.textContent?.includes("12 km"));
    assert.ok(bearingBtn.textContent?.includes("-15.0°"));
    assert.ok(pitchBtn.textContent?.includes("30.0°"));

    fireEvent.click(zoomBtn);
    assert.ok(screen.getByTestId("status-readout-editor"));
    assert.equal(document.activeElement?.getAttribute("data-testid"), "status-edit-zoom");

    // Clicking another readout switches focus without closing the editor.
    fireEvent.click(bearingBtn);
    assert.equal(document.activeElement?.getAttribute("data-testid"), "status-edit-bearing");

    // Pressing Escape closes the editor and restores focus to the trigger.
    fireEvent.keyDown(document, { key: "Escape" });
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
    assert.equal(document.activeElement?.getAttribute("data-testid"), "status-bar-edit-bearing");
  });

  it("does not overwrite typed inputs when pointer coordinates update in the background", async () => {
    const { engine, flights } = createFakeEngine();
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const lonInput = screen.getByTestId("status-edit-coord-x") as HTMLInputElement;
    const latInput = screen.getByTestId("status-edit-coord-y") as HTMLInputElement;

    fireEvent.change(lonInput, { target: { value: "2.3522" } });
    fireEvent.change(latInput, { target: { value: "48.8566" } });

    // Simulate pointer moving over the map while user is editing.
    act(() => {
      useAppStore.setState({ pointerCoords: [10.12345, 20.54321] });
    });

    assert.equal(lonInput.value, "2.3522");
    assert.equal(latInput.value, "48.8566");

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.deepEqual(flights, [{ center: [2.3522, 48.8566] }]);
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
  });

  it("validates camera fields inline and applies only edited values", async () => {
    const { engine, flights } = createFakeEngine();
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    const pitchInput = screen.getByTestId("status-edit-pitch") as HTMLInputElement;
    const bearingInput = screen.getByTestId("status-edit-bearing") as HTMLInputElement;

    // Enter invalid zoom and pitch.
    fireEvent.change(zoomInput, { target: { value: "99" } });
    fireEvent.change(pitchInput, { target: { value: "-5" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 0);
    assert.ok(screen.getByTestId("status-readout-editor"));
    assert.equal(zoomInput.getAttribute("aria-invalid"), "true");
    assert.equal(pitchInput.getAttribute("aria-invalid"), "true");

    // Fix zoom and pitch and enter a bearing > 180 to verify normalization.
    fireEvent.change(zoomInput, { target: { value: "13.5" } });
    fireEvent.change(pitchInput, { target: { value: "45" } });
    fireEvent.change(bearingInput, { target: { value: "270" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.deepEqual(flights, [{ zoom: 13.5, pitch: 45, bearing: -90 }]);
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
  });

  it("converts edited eye altitude to target zoom and syncs display units", async () => {
    const { engine, flights } = createFakeEngine({ zoom: 10, altitude: 12_000, pitch: 0 });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    const unitSelect = screen.getByTestId("status-edit-altitude-unit") as HTMLSelectElement;
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;

    assert.equal(unitSelect.value, "km");
    assert.equal(altInput.value, "12");

    // Halving altitude from 12 km to 6 km updates zoom preview to 11.
    fireEvent.change(altInput, { target: { value: "6" } });
    assert.equal(zoomInput.value, "11");

    // Switching unit to metres converts 6 km to 6000 m.
    fireEvent.change(unitSelect, { target: { value: "m" } });
    assert.equal(altInput.value, "6000");

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    assert.ok(Math.abs((flights[0]?.zoom ?? 0) - 11) < 1e-6);
    assert.equal(flights[0]?.center, undefined);
  });

  it("supports projected coordinate editing in the active Map CRS (EPSG:2056) and converts to WGS84", async () => {
    const { engine, flights } = createFakeEngine({
      center: [7.438632, 46.951083],
      mapCrs: { id: "epsg-2056", code: "EPSG:2056" },
    });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: {
          ...state.preferences.map,
          coordinateFormat: "dd",
          coordinateEpsgCode: 3857,
        },
      },
    }));
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const useMapCrsBtn = screen.getByTestId("status-edit-use-map-crs");
    assert.ok(useMapCrsBtn.textContent?.includes("EPSG:2056"));

    fireEvent.click(useMapCrsBtn);
    await flushAsync();

    const xInput = screen.getByTestId("status-edit-coord-x") as HTMLInputElement;
    const yInput = screen.getByTestId("status-edit-coord-y") as HTMLInputElement;
    assert.ok(Math.abs(Number(xInput.value) - 2_600_000) < 50, xInput.value);
    assert.ok(Math.abs(Number(yInput.value) - 1_200_000) < 50, yInput.value);

    // Move east by ~83 km to Zurich (EPSG:2056 ~2683141, 1247935 -> ~8.5417 E, 47.3769 N).
    fireEvent.change(xInput, { target: { value: "2683141" } });
    fireEvent.change(yInput, { target: { value: "1247935" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    assert.ok(flights[0]?.center !== undefined);
    assert.ok(Math.abs(flights[0]!.center![0] - 8.5417) < 0.01, String(flights[0]!.center![0]));
    assert.ok(Math.abs(flights[0]!.center![1] - 47.3769) < 0.01, String(flights[0]!.center![1]));
    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "epsg");
    assert.equal(useAppStore.getState().preferences.map.coordinateEpsgCode, 2056);
  });

  it("supports switching coordinate format to DMS and navigating from a DMS coordinate string", async () => {
    const { engine, flights } = createFakeEngine();
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const formatSelect = screen.getByTestId("status-edit-coord-format") as HTMLSelectElement;
    fireEvent.change(formatSelect, { target: { value: "dms" } });
    await flushAsync();

    // Format change stays local to the draft until Apply.
    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "dd");
    const textInput = screen.getByTestId("status-edit-coord-text") as HTMLInputElement;
    fireEvent.change(textInput, { target: { value: `48°51'24"N 2°21'8"E` } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "dms");
    assert.equal(flights.length, 1);
    assert.ok(flights[0]?.center !== undefined);
    assert.ok(Math.abs(flights[0]!.center![0] - 2.3522) < 1e-3);
    assert.ok(Math.abs(flights[0]!.center![1] - 48.8567) < 1e-3);
  });

  it("closes on Cancel and outside click without moving the map", () => {
    const { engine, flights } = createFakeEngine();
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-pitch"));
    fireEvent.change(screen.getByTestId("status-edit-pitch"), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    assert.equal(screen.queryByTestId("status-readout-editor"), null);
    assert.equal(flights.length, 0);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    assert.ok(screen.getByTestId("status-readout-editor"));
    fireEvent.mouseDown(document.body);
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
    assert.equal(flights.length, 0);
  });

  it("hides eye altitude input when camera altitude is unavailable and submits zoom on Enter", async () => {
    const { engine, flights } = createFakeEngine({ altitude: null, zoom: 6 });
    renderStatusBar(engine);

    assert.equal(screen.queryByTestId("status-bar-edit-altitude"), null);
    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    assert.equal(screen.queryByTestId("status-edit-altitude"), null);

    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    fireEvent.change(zoomInput, { target: { value: "8.25" } });
    fireEvent.submit(zoomInput.form!);
    await flushAsync();

    assert.deepEqual(flights, [{ zoom: 8.25 }]);
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
  });

  it("reports unknown EPSG codes inline without clobbering the saved EPSG preference", async () => {
    const { engine } = createFakeEngine({ center: [-74.006, 40.7128] });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: {
          ...state.preferences.map,
          coordinateFormat: "epsg",
          coordinateEpsgCode: 3857,
        },
      },
    }));
    renderStatusBar(engine);
    await flushAsync();

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const epsgInput = screen.getByTestId("status-edit-epsg-code") as HTMLInputElement;
    fireEvent.change(epsgInput, { target: { value: "999999" } });
    await flushAsync();

    assert.ok(document.body.textContent?.includes("EPSG:999999 is not a recognized EPSG code."));
    assert.equal(useAppStore.getState().preferences.map.coordinateEpsgCode, 3857);
  });

  it("recomputes displayed zoom when latitude changes after editing eye altitude so preview matches Apply", async () => {
    const { engine, flights } = createFakeEngine({
      center: [0, 0],
      zoom: 10,
      altitude: 10_000,
      pitch: 0,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    const latInput = screen.getByTestId("status-edit-coord-y") as HTMLInputElement;

    // Halve altitude from 10 km to 5 km (zoom -> 11), then move latitude from 0 to 60 deg
    // (cos 60 = 0.5 -> zoom -> 10).
    fireEvent.change(altInput, { target: { value: "5" } });
    assert.equal(zoomInput.value, "11");

    fireEvent.change(latInput, { target: { value: "60" } });
    assert.equal(zoomInput.value, "10");

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    assert.ok(Math.abs((flights[0]?.zoom ?? 0) - 10) < 1e-6);
    assert.deepEqual(flights[0]?.center, [0, 60]);
  });

  it("reverts pending coordinate format and EPSG changes on Cancel and Escape", async () => {
    const { engine, flights } = createFakeEngine({
      center: [7.438632, 46.951083],
      mapCrs: { id: "epsg-2056", code: "EPSG:2056" },
    });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: {
          ...state.preferences.map,
          coordinateFormat: "dd",
          coordinateEpsgCode: 3857,
        },
      },
    }));
    renderStatusBar(engine);

    // Switch to Map CRS (EPSG:2056) and cancel.
    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    fireEvent.click(screen.getByTestId("status-edit-use-map-crs"));
    await flushAsync();
    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "dd");
    assert.equal(useAppStore.getState().preferences.map.coordinateEpsgCode, 3857);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "dd");
    assert.equal(useAppStore.getState().preferences.map.coordinateEpsgCode, 3857);

    // Switch to DMS and press Escape.
    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    fireEvent.change(screen.getByTestId("status-edit-coord-format"), { target: { value: "dms" } });
    await flushAsync();
    fireEvent.keyDown(document, { key: "Escape" });

    assert.equal(useAppStore.getState().preferences.map.coordinateFormat, "dd");
    assert.equal(useAppStore.getState().preferences.map.coordinateEpsgCode, 3857);
    assert.equal(flights.length, 0);
  });

  it("preserves invalid typed coordinates and surfaces an error instead of discarding them on format change", async () => {
    const { engine } = createFakeEngine({ center: [-0.12775, 51.507351] });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const lonInput = screen.getByTestId("status-edit-coord-x") as HTMLInputElement;
    const formatSelect = screen.getByTestId("status-edit-coord-format") as HTMLSelectElement;

    fireEvent.change(lonInput, { target: { value: "999" } });
    fireEvent.change(formatSelect, { target: { value: "dms" } });
    await flushAsync();

    // Format stayed DD, invalid input was preserved, and inline validation error is shown.
    assert.equal(formatSelect.value, "dd");
    assert.equal(lonInput.value, "999");
    assert.equal(lonInput.getAttribute("aria-invalid"), "true");
    assert.ok(document.body.textContent?.includes("Enter a longitude between -180 and 180."));
  });

  it("labels coordinate editing explicitly as map center when pointer differs from center", () => {
    const { engine } = createFakeEngine({ center: [-0.12775, 51.507351] });
    useAppStore.setState({ pointerCoords: [10.5, 20.25] });
    renderStatusBar(engine);

    const coordsBtn = screen.getByTestId("status-bar-edit-coords");
    assert.ok(coordsBtn.textContent?.includes("10.50000, 20.25000"));
    assert.ok(coordsBtn.getAttribute("title")?.includes("map center"));
    assert.ok(coordsBtn.getAttribute("aria-label")?.includes("map center"));

    fireEvent.click(coordsBtn);
    assert.ok(screen.getByTestId("status-readout-editor").textContent?.includes("Map center"));
    assert.equal((screen.getByTestId("status-edit-coord-x") as HTMLInputElement).value, "-0.12775");
    assert.equal(
      (screen.getByTestId("status-edit-coord-y") as HTMLInputElement).value,
      "51.507351",
    );
  });

  it("updates linked zoom preview asynchronously for explicit-EPSG text coordinates", async () => {
    const { engine, flights } = createFakeEngine({
      center: [0, 0],
      zoom: 10,
      altitude: 10_000,
      pitch: 0,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;

    // Halve altitude to 5 km at equator (zoom -> 11).
    fireEvent.change(altInput, { target: { value: "5" } });
    assert.equal(zoomInput.value, "11");

    // Switch to DMS text mode and type an explicit-EPSG coordinate in Bern (~46.95 N).
    fireEvent.change(screen.getByTestId("status-edit-coord-format"), { target: { value: "dms" } });
    await flushAsync();
    fireEvent.change(screen.getByTestId("status-edit-coord-text"), {
      target: { value: "2600000, 1200000 (EPSG:2056)" },
    });
    await flushAsync();

    // Preview zoom updates asynchronously to match Bern's latitude (~10.45), not 11.
    const previewZoom = Number(zoomInput.value);
    assert.ok(previewZoom < 10.6 && previewZoom > 10.3, zoomInput.value);

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    assert.ok(Math.abs((flights[0]?.zoom ?? 0) - previewZoom) < 0.01);
  });

  it("mounts fresh camera values synchronously when reopened after camera moves", () => {
    let currentZoom = 10;
    const engine = {
      readView: () => ({
        center: [0, 0] as [number, number],
        zoom: currentZoom,
        bearing: 0,
        pitch: 0,
      }),
      readCameraAltitude: () => 10_000,
      readProjection: () => "mercator",
      getMapCrs: () => null,
      flyTo: () => {},
    } as unknown as MapEngine;
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 10, bearing: 0, pitch: 0 },
      pointerCoords: [0, 0],
      cameraAltitude: 10_000,
    });
    renderStatusBar(engine);

    // First open: type a draft value and cancel.
    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    fireEvent.change(screen.getByTestId("status-edit-zoom"), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Move live camera and reopen: input immediately reflects the new live zoom and is focused.
    currentZoom = 7.25;
    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    assert.equal(zoomInput.value, "7.25");
    assert.equal(document.activeElement?.getAttribute("data-testid"), "status-edit-zoom");
  });

  it("rejects eye altitudes that fall outside the project zoom bounds instead of silently clamping", async () => {
    const { engine, flights } = createFakeEngine({ zoom: 10, altitude: 12_000, pitch: 0 });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: {
          ...state.preferences.map,
          minZoom: 8,
          maxZoom: 14,
        },
      },
    }));
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    fireEvent.change(altInput, { target: { value: "50 m" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 0);
    assert.equal(altInput.getAttribute("aria-invalid"), "true");
    assert.ok(document.body.textContent?.includes("Eye altitude is outside the supported range."));
  });

  it("preserves exact typed coordinates across format switches and cancels stale async reseeds on typing", async () => {
    const { engine, flights } = createFakeEngine({ center: [0, 0] });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const lonInput = screen.getByTestId("status-edit-coord-x") as HTMLInputElement;
    const latInput = screen.getByTestId("status-edit-coord-y") as HTMLInputElement;

    fireEvent.change(lonInput, { target: { value: "2.352211" } });
    fireEvent.change(latInput, { target: { value: "48.856622" } });

    // Switch to DMS (which rounds to whole seconds in display) and Apply without re-typing.
    fireEvent.change(screen.getByTestId("status-edit-coord-format"), { target: { value: "dms" } });
    await flushAsync();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    assert.deepEqual(flights[0]?.center, [2.352211, 48.856622]);
  });

  it("invalidates cached exact center when EPSG code changes and validates displayed X/Y in the new CRS", async () => {
    const { engine, flights } = createFakeEngine({ center: [0, 0] });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    fireEvent.change(screen.getByTestId("status-edit-coord-x"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("status-edit-coord-y"), { target: { value: "48" } });

    // Switch to EPSG:3857 (populates large metre values in X/Y).
    fireEvent.change(screen.getByTestId("status-edit-coord-format"), { target: { value: "epsg" } });
    await flushAsync();

    // Change EPSG code directly to 4326 while metre values remain in X/Y.
    fireEvent.change(screen.getByTestId("status-edit-epsg-code"), { target: { value: "4326" } });
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    // Metre X/Y must be rejected under EPSG:4326 rather than reusing the stale DD center.
    assert.equal(flights.length, 0);
    assert.equal(screen.getByTestId("status-edit-coord-x").getAttribute("aria-invalid"), "true");
  });

  it("allows camera-only zoom edits even when an untouched saved EPSG preference is unknown", async () => {
    const { engine, flights } = createFakeEngine({ center: [-74.006, 40.7128], zoom: 10 });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: {
          ...state.preferences.map,
          coordinateFormat: "epsg",
          coordinateEpsgCode: 999999,
        },
      },
    }));
    renderStatusBar(engine);
    await flushAsync();

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    fireEvent.change(screen.getByTestId("status-edit-zoom"), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.deepEqual(flights, [{ zoom: 12.5 }]);
    assert.equal(screen.queryByTestId("status-readout-editor"), null);
  });

  it("preserves small typed altitudes when switching units between m and km", () => {
    const { engine } = createFakeEngine({ zoom: 22, altitude: 4, pitch: 0 });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    const unitSelect = screen.getByTestId("status-edit-altitude-unit") as HTMLSelectElement;

    assert.equal(unitSelect.value, "m");
    fireEvent.change(altInput, { target: { value: "4" } });
    fireEvent.change(unitSelect, { target: { value: "km" } });
    assert.equal(altInput.value, "0.004");

    fireEvent.change(unitSelect, { target: { value: "m" } });
    assert.equal(altInput.value, "4");
  });

  it("keeps altitude unit conversion synchronized after editing zoom then latitude", async () => {
    const { engine, flights } = createFakeEngine({
      center: [0, 0],
      zoom: 10,
      altitude: 10_000,
      pitch: 0,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    const unitSelect = screen.getByTestId("status-edit-altitude-unit") as HTMLSelectElement;
    const latInput = screen.getByTestId("status-edit-coord-y") as HTMLInputElement;

    // Set zoom to 11 (altitude preview -> 5 km), then change latitude to 60 (altitude -> 2.5 km).
    fireEvent.change(zoomInput, { target: { value: "11" } });
    assert.equal(altInput.value, "5");

    fireEvent.change(latInput, { target: { value: "60" } });
    assert.equal(altInput.value, "2.5");

    // Switching unit to metres displays 2500 (not stale 5000).
    fireEvent.change(unitSelect, { target: { value: "m" } });
    assert.equal(altInput.value, "2500");

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.deepEqual(flights, [{ center: [0, 60], zoom: 11 }]);
  });

  it("uses live camera pitch when applying an altitude-only edit after pitch changes", async () => {
    const { engine, flights, state } = createFakeEngine({
      center: [0, 0],
      zoom: 10,
      pitch: 0,
      altitude: 12_000,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-altitude"));
    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    // User edits eye altitude from 12 km to 10 km without touching pitch.
    fireEvent.change(altInput, { target: { value: "10" } });

    // Simulate keyboard/programmatic camera tilt to 60 deg (altitude halves to 6 km at zoom 10).
    state.pitch = 60;
    state.altitude = 6_000;

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 1);
    const expectedZoom = 10 + Math.log2(6_000 / 10_000);
    assert.ok(Math.abs((flights[0].zoom ?? 0) - expectedZoom) < 1e-6, String(flights[0].zoom));
    assert.equal(flights[0].pitch, undefined);
  });

  it("disables orientation editing in 2D scenes while preserving live readouts", async () => {
    const { engine, flights } = createFakeEngine({
      zoom: 10,
      bearing: 0,
      pitch: 0,
      supportsOrientation: false,
    });
    renderStatusBar(engine);

    // Live bearing and pitch readouts stay visible in the status bar.
    assert.ok(screen.getByTestId("status-bar-edit-bearing").textContent?.includes("0.0°"));
    assert.ok(screen.getByTestId("status-bar-edit-pitch").textContent?.includes("0.0°"));

    fireEvent.click(screen.getByTestId("status-bar-edit-bearing"));
    const bearingInput = screen.getByTestId("status-edit-bearing") as HTMLInputElement;
    const pitchInput = screen.getByTestId("status-edit-pitch") as HTMLInputElement;
    assert.equal(bearingInput.disabled, true);
    assert.equal(pitchInput.disabled, true);
    assert.equal(document.activeElement?.getAttribute("data-testid"), "status-edit-zoom");

    fireEvent.change(screen.getByTestId("status-edit-zoom"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.deepEqual(flights, [{ zoom: 12 }]);
  });

  it("keeps the editor open with an error when Apply is clicked during a scene-mode morph", async () => {
    const { engine, flights } = createFakeEngine({
      zoom: 10,
      isMorphing: true,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    fireEvent.change(screen.getByTestId("status-edit-zoom"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 0);
    assert.ok(screen.getByTestId("status-readout-editor"));
    assert.ok(screen.getByTestId("status-edit-submit-error"));
  });

  it("disables Apply while a user-requested format switch is still pending", async () => {
    const { engine } = createFakeEngine({
      center: [7.438632, 46.951083],
      mapCrs: { id: "epsg:2056", code: "EPSG:2056" },
    });
    useAppStore.setState((s) => ({
      preferences: {
        ...s.preferences,
        map: {
          ...s.preferences.map,
          coordinateFormat: "dd",
          coordinateEpsgCode: 3857,
        },
      },
    }));
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-coords"));
    const applyBtn = screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    assert.equal(applyBtn.disabled, false);

    // Clicking "Use EPSG:2056" begins an async format transition; Apply stays
    // disabled until the transition settles, then switches the draft to EPSG:2056.
    fireEvent.click(screen.getByTestId("status-edit-use-map-crs"));
    assert.equal(applyBtn.disabled, true);
    await flushAsync();
    assert.equal(applyBtn.disabled, false);
    assert.equal((screen.getByTestId("status-edit-epsg-code") as HTMLInputElement).value, "2056");
  });

  it("reveals eye altitude once initially missing terrain elevation loads without resetting edits", async () => {
    const { engine, state } = createFakeEngine({
      zoom: 10,
      pitch: 0,
      altitude: 2_500,
      terrainElevation: null,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    // Initially hidden because terrain elevation is null.
    assert.equal(screen.queryByTestId("status-edit-altitude"), null);

    const zoomInput = screen.getByTestId("status-edit-zoom") as HTMLInputElement;
    fireEvent.change(zoomInput, { target: { value: "11.5" } });

    // Terrain tile finishes loading and reports 500 m elevation.
    state.terrainElevation = 500;
    act(() => {
      window.dispatchEvent(new Event(MAP_DISPLAY_CRS_EVENT));
    });

    const altInput = screen.getByTestId("status-edit-altitude") as HTMLInputElement;
    assert.equal(altInput.value, "2.5");
    // User's typed zoom must remain untouched.
    assert.equal(zoomInput.value, "11.5");
  });

  it("refreshes orientation support after morph finishes and reports error for dirty orientation edits", async () => {
    const { engine, flights, state } = createFakeEngine({
      zoom: 10,
      bearing: 0,
      pitch: 0,
      supportsOrientation: true,
      isMorphing: true,
    });
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-bearing"));
    const bearingInput = screen.getByTestId("status-edit-bearing") as HTMLInputElement;
    assert.equal(bearingInput.disabled, false);
    fireEvent.change(bearingInput, { target: { value: "45" } });

    // Morph to 2D finishes while the editor is open.
    state.isMorphing = false;
    state.supportsOrientation = false;
    act(() => {
      window.dispatchEvent(new Event(MAP_DISPLAY_CRS_EVENT));
    });

    // Inputs disable without resetting the typed value, and Apply reports an error instead of closing.
    assert.equal(bearingInput.disabled, true);
    assert.equal(bearingInput.value, "45");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flushAsync();

    assert.equal(flights.length, 0);
    assert.ok(screen.getByTestId("status-readout-editor"));
    assert.ok(screen.getByTestId("status-edit-submit-error"));
  });

  it("does not swallow Escape when focus is in an external element outside the popover", () => {
    const { engine } = createFakeEngine();
    renderStatusBar(engine);

    fireEvent.click(screen.getByTestId("status-bar-edit-zoom"));
    assert.ok(screen.getByTestId("status-readout-editor"));

    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    try {
      externalInput.focus();
      fireEvent.keyDown(externalInput, { key: "Escape" });
      assert.ok(screen.getByTestId("status-readout-editor"));
    } finally {
      externalInput.remove();
    }
  });
});
