import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { useAppStore } from "@geolibre/core";
import type { EsriWaybackControl } from "maplibre-gl-esri-wayback";
import { attachStoreSync } from "../packages/plugins/src/plugins/maplibre-esri-wayback";

const CURRENT_ID = "esri-wayback-layer";
const PERSISTENT_ID = "esri-wayback-release-2026-12-17";
const release = { releaseNum: 12718, releaseDateLabel: "2026-12-17", itemURL: "https://x/tile" };
const older = { releaseNum: 63116, releaseDateLabel: "2026-09-24", itemURL: "https://x/older" };
const october = Date.UTC(2025, 9, 24);

/** A stand-in for the upstream control: its state, its events, and a style with the given layers. */
function fakeControl(layerIds: string[]) {
  const handlers = new Map<string, () => void>();
  const state = {
    releases: [release, older],
    selectedRelease: release,
    localChangesLoading: false,
    acquisitionDates: {} as Record<number, number>,
    acquisitionDatesLoading: false,
  };
  const control = {
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    getState: () => state,
    getMap: () => ({
      getLayer: (id: string) => layerIds.includes(id) || undefined,
      getSource: () => undefined,
      getStyle: () => ({
        layers: layerIds.map((id) => ({ id, type: "raster", source: `${id}-source` })),
      }),
    }),
  };
  attachStoreSync(control as unknown as EsriWaybackControl);
  return {
    layerIds,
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
});
