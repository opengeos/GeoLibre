import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getHistoryCoalesceMs, setHistoryCoalesceMs, undo, useAppStore } from "@geolibre/core";
import type { EsriWaybackControl } from "maplibre-gl-esri-wayback";
import {
  attachStoreSync,
  detachStoreSync,
} from "../packages/plugins/src/plugins/maplibre-esri-wayback";

const CURRENT_ID = "esri-wayback-layer";
const PERSISTENT_ID = "esri-wayback-release-2026-12-17";
const release = { releaseNum: 12718, releaseDateLabel: "2026-12-17", itemURL: "https://x/tile" };
const older = { releaseNum: 63116, releaseDateLabel: "2026-09-24", itemURL: "https://x/older" };
const october = Date.UTC(2025, 9, 24);

let attached: EsriWaybackControl | null = null;

/** A stand-in for the upstream control: its state, its events, and a style with the given layers. */
function fakeControl(layerIds: string[]) {
  const handlers = new Map<string, () => void>();
  const state = {
    releases: [release, older],
    selectedRelease: release,
    localChangesOnly: true,
    error: null as string | null,
    localChangesLoading: false,
    localChangesPoint: { longitude: -83.92, latitude: 35.96 },
    acquisitionDates: {} as Record<number, number>,
    acquisitionDatesLoading: false,
  };
  const center = { lng: -83.92, lat: 35.96 };
  const control = {
    off: () => {},
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    getState: () => state,
    getMap: () => ({
      getCenter: () => ({ ...center }),
      getLayer: (id: string) => layerIds.includes(id) || undefined,
      getSource: () => undefined,
      getStyle: () => ({
        layers: layerIds.map((id) => ({ id, type: "raster", source: `${id}-source` })),
      }),
    }),
  };
  attached = control as unknown as EsriWaybackControl;
  attachStoreSync(attached);
  return {
    moveTo: (lng: number, lat: number) => Object.assign(center, { lng, lat }),
    emit: (event: string, patch: Partial<typeof state> = {}) => {
      Object.assign(state, patch);
      handlers.get(event)?.();
    },
  };
}

const layer = (id: string) => useAppStore.getState().layers.find((item) => item.id === id);
const undoSteps = () => useAppStore.temporal.getState().pastStates.length;

describe("Esri Wayback acquisition dates in layer names", () => {
  beforeEach(() => useAppStore.setState({ layers: [] }));
  afterEach(() => {
    if (attached) detachStoreSync(attached);
    attached = null;
  });

  it("adds the date to the current layer when it arrives, outside undo history", () => {
    const control = fakeControl([CURRENT_ID]);
    control.emit("releasechange");
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17");

    const steps = undoSteps();
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17 (acquired 2025-10-24)");
    assert.equal(layer(CURRENT_ID)?.metadata.waybackAcquisitionDate, "2025-10-24");

    // Held while the next location loads, dropped once no date is known.
    control.emit("statechange", { acquisitionDates: {}, localChangesLoading: true });
    assert.match(layer(CURRENT_ID)!.name, /acquired 2025-10-24/);
    control.emit("statechange", { localChangesLoading: false });
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17");
    assert.equal(undoSteps(), steps);
  });

  it("keeps a name the user typed until another release is selected", () => {
    const control = fakeControl([CURRENT_ID]);
    control.emit("releasechange");
    useAppStore.getState().updateLayer(CURRENT_ID, { name: "Before construction" });
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    assert.equal(layer(CURRENT_ID)?.name, "Before construction");
    control.emit("releasechange", { selectedRelease: older });
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-09-24");
  });

  it("keeps the date a persistent layer was added with", () => {
    const control = fakeControl([PERSISTENT_ID]);
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    const name = "Esri Wayback 2026-12-17 (acquired 2025-10-24)";
    assert.equal(layer(PERSISTENT_ID)?.name, name);
    control.emit("statechange", { acquisitionDates: { 12718: Date.UTC(2020, 0, 1) } });
    assert.equal(layer(PERSISTENT_ID)?.name, name);
    useAppStore.getState().updateLayer(PERSISTENT_ID, { name: "Mine" });
    control.emit("statechange");
    assert.equal(layer(PERSISTENT_ID)?.name, "Mine");
  });

  it("dates a persistent layer added before its date loaded, outside undo history", () => {
    const control = fakeControl([PERSISTENT_ID]);
    control.emit("statechange", { acquisitionDatesLoading: true });
    assert.equal(layer(PERSISTENT_ID)?.name, "Esri Wayback 2026-12-17");

    const steps = undoSteps();
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    assert.equal(layer(PERSISTENT_ID)?.name, "Esri Wayback 2026-12-17 (acquired 2025-10-24)");
    control.emit("statechange");
    assert.equal(undoSteps(), steps);
  });

  it("does not date a persistent layer from a place the map moved to", () => {
    const control = fakeControl([PERSISTENT_ID]);
    control.emit("statechange", { acquisitionDatesLoading: true });
    control.moveTo(36.82, -1.29);
    control.emit("statechange", {
      acquisitionDates: { 12718: october },
      localChangesPoint: { longitude: 36.82, latitude: -1.29 },
    });
    assert.equal(layer(PERSISTENT_ID)?.name, "Esri Wayback 2026-12-17");
  });

  it("does not give a release picked mid-move the previous place's date", () => {
    const control = fakeControl([CURRENT_ID]);
    control.emit("releasechange", { acquisitionDates: { 12718: october, 63116: october } });
    control.moveTo(-83.9, 35.9);
    // The name holds during the move, but a new release starts without a date.
    control.emit("statechange");
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17 (acquired 2025-10-24)");
    control.emit("releasechange", { selectedRelease: older });
    control.emit("statechange");
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-09-24");
  });

  it("brings the date back up to date after an undo", async (t) => {
    const coalesceMs = getHistoryCoalesceMs();
    setHistoryCoalesceMs(0);
    t.after(() => setHistoryCoalesceMs(coalesceMs));
    const control = fakeControl([CURRENT_ID]);
    control.emit("releasechange");
    useAppStore.getState().setLayerVisibility(CURRENT_ID, false);
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    undo();
    await Promise.resolve();
    assert.equal(layer(CURRENT_ID)?.visible, true);
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17 (acquired 2025-10-24)");
    assert.equal(useAppStore.temporal.getState().futureStates.length, 1);
  });

  it("drops the previous place's date when the lookup for a new place fails", () => {
    const control = fakeControl([CURRENT_ID]);
    control.emit("releasechange", { acquisitionDates: { 12718: october } });
    control.moveTo(-83.9, 35.9);
    control.emit("statechange", { acquisitionDates: {}, localChangesLoading: true });
    assert.match(layer(CURRENT_ID)!.name, /acquired 2025-10-24/);
    control.emit("statechange", { localChangesLoading: false, error: "unavailable" });
    assert.equal(layer(CURRENT_ID)?.name, "Esri Wayback 2026-12-17");
  });

  it("keeps a late date on a persistent layer after an undo", async (t) => {
    const coalesceMs = getHistoryCoalesceMs();
    setHistoryCoalesceMs(0);
    t.after(() => setHistoryCoalesceMs(coalesceMs));
    const control = fakeControl([PERSISTENT_ID]);
    control.emit("statechange", { acquisitionDatesLoading: true });
    useAppStore.getState().setLayerVisibility(PERSISTENT_ID, false);
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    undo();
    await Promise.resolve();
    assert.equal(layer(PERSISTENT_ID)?.visible, true);
    assert.equal(layer(PERSISTENT_ID)?.name, "Esri Wayback 2026-12-17 (acquired 2025-10-24)");

    // Undoing the add itself still removes the layer.
    undo();
    await Promise.resolve();
    assert.equal(layer(PERSISTENT_ID), undefined);
  });

  it("restores each layer's own late date, even after the panel was closed", async (t) => {
    const coalesceMs = getHistoryCoalesceMs();
    setHistoryCoalesceMs(0);
    t.after(() => setHistoryCoalesceMs(coalesceMs));
    const store = useAppStore.getState();
    const control = fakeControl([PERSISTENT_ID]);

    // Added and hidden in one place before its date loads, then removed.
    control.emit("statechange", { acquisitionDates: {}, acquisitionDatesLoading: true });
    store.setLayerVisibility(PERSISTENT_ID, false);
    control.emit("statechange", { acquisitionDates: { 12718: october } });
    store.removeLayer(PERSISTENT_ID);

    // The same release, added in another place before that date loads.
    control.moveTo(36.82, -1.29);
    control.emit("statechange", {
      acquisitionDates: {},
      localChangesPoint: { longitude: 36.82, latitude: -1.29 },
    });
    control.emit("statechange", { acquisitionDates: { 12718: Date.UTC(2020, 0, 1) } });
    assert.match(layer(PERSISTENT_ID)!.name, /acquired 2020-01-01/);

    // Undo the second add, the removal, and the hiding while the panel is closed.
    detachStoreSync(attached!);
    undo();
    undo();
    undo();
    assert.equal(layer(PERSISTENT_ID)?.name, "Esri Wayback 2026-12-17");
    fakeControl([PERSISTENT_ID]);
    assert.match(layer(PERSISTENT_ID)!.name, /acquired 2025-10-24/);
  });

  it("keeps a typed name when the panel reopens before its releases load", () => {
    fakeControl([PERSISTENT_ID]).emit("statechange");
    useAppStore.getState().updateLayer(PERSISTENT_ID, { name: "Mine" });
    detachStoreSync(attached!);

    const reopened = fakeControl([PERSISTENT_ID]);
    reopened.emit("statechange", { releases: [] });
    assert.equal(layer(PERSISTENT_ID)?.metadata.waybackReleaseNumber, 12718);
    reopened.emit("statechange", { releases: [release, older] });
    assert.equal(layer(PERSISTENT_ID)?.name, "Mine");
  });
});
