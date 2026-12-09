import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { renderHook } from "@testing-library/react";
import type { GeoLibreLayer } from "../packages/core/src";

const { useAddDataDialogState } =
  await import("../apps/geolibre-desktop/src/hooks/toolbar/useAddDataDialogState");
const { OPEN_ADD_DATA_EVENT } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/open-add-data");
const { addCityLayers } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add");

const layer = (id: string): GeoLibreLayer => ({
  id,
  name: id,
  type: "geojson",
  source: { type: "geojson" },
  visible: true,
  opacity: 1,
  style: {},
  metadata: {},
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
