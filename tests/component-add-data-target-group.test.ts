import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { renderHook } from "@testing-library/react";
import type { GeoLibreLayer } from "../packages/core/src";
import { createBaseLayer } from "../apps/geolibre-desktop/src/components/layout/add-data/helpers";

const { useAddDataDialogState } =
  await import("../apps/geolibre-desktop/src/hooks/toolbar/useAddDataDialogState");
const { OPEN_ADD_DATA_EVENT } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/open-add-data");
const { addCityLayers } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add");

const layer = (id: string): GeoLibreLayer => ({
  ...createBaseLayer(id, "geojson", { type: "geojson" }),
  id,
});

it("keeps a city model's group nested in the group the dialog was opened from", () => {
  const store = useAppStore.getState();
  const target = store.addLayerGroup("target");
  const hook = renderHook(() => useAddDataDialogState(false));
  act(() => {
    window.dispatchEvent(
      new CustomEvent(OPEN_ADD_DATA_EVENT, { detail: { kind: "cityjson", groupId: target } }),
    );
  });
  addCityLayers(
    [layer("x"), layer("y")],
    "town",
    (item) => useAppStore.getState().addLayer(item),
    target,
  );
  act(() => hook.result.current.dialogProps.onOpenChange(false));
  const { layers, layerGroups } = useAppStore.getState();
  const model = layerGroups.find((group) => group.name === "town");
  assert.equal(model?.parentId, target);
  assert.deepEqual(
    layers.map((item) => item.groupId),
    [model?.id, model?.id],
  );
});

it("moves the layers of an importer's own root group into the target group", () => {
  const store = useAppStore.getState();
  const target = store.addLayerGroup("target");
  const hook = renderHook(() => useAddDataDialogState(false));
  act(() => {
    window.dispatchEvent(
      new CustomEvent(OPEN_ADD_DATA_EVENT, { detail: { kind: "arcgis", groupId: target } }),
    );
  });
  // An importer that groups its layers without nesting the group (ArcGIS sublayers).
  for (const id of ["x", "y"]) useAppStore.getState().addLayer(layer(id));
  useAppStore.getState().addLayerGroup("service", ["x", "y"]);
  act(() => hook.result.current.dialogProps.onOpenChange(false));
  assert.deepEqual(
    useAppStore.getState().layers.map((item) => item.groupId),
    [target, target],
  );
});
