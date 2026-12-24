import {
  act,
  fireEvent,
  render,
  screen,
  useAppStore,
  useDesktopSettingsStore,
} from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import type { FeatureCollection } from "geojson";
import { createElement, type ComponentProps } from "react";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { EditMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/EditMenu");
const { presetHiddenSets } = await import("../apps/geolibre-desktop/src/lib/ui-profile");
const { DEFAULT_UI_PROFILE_SETTINGS } =
  await import("../apps/geolibre-desktop/src/hooks/useDesktopSettings");

// Edit → Find similar features…, the way into the panel.

type Props = ComponentProps<typeof EditMenu>;

const towns: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", id: "a", properties: { residents: 900 }, geometry: null as never },
    { type: "Feature", id: "b", properties: { residents: 4200 }, geometry: null as never },
  ],
};

function renderMenu(): void {
  const props: Props = {
    chrome: { buttonClass: "", buttonSize: "sm", iconClassName: "", renderLabel: (label) => label },
    mapControllerRef: { current: null },
  };
  render(createElement(EditMenu, props));
}

async function openMenu(): Promise<HTMLElement> {
  fireEvent.keyDown(screen.getByRole("button", { name: "Edit" }), { key: "Enter" });
  return screen.findByRole("menuitem", { name: "Find similar features…" });
}

it("stays disabled until a layer holds features", async () => {
  renderMenu();
  const item = await openMenu();
  assert.equal(item.getAttribute("aria-disabled"), "true");

  // A tile layer has no features of its own to compare.
  act(() => useAppStore.getState().addLayer(geojsonLayer({ id: "tiles", geojson: undefined })));
  assert.equal(item.getAttribute("aria-disabled"), "true");

  act(() => useAppStore.getState().addLayer(geojsonLayer({ id: "towns", geojson: towns })));
  assert.notEqual(
    screen.getByRole("menuitem", { name: "Find similar features…" }).getAttribute("aria-disabled"),
    "true",
  );
});

it("opens the panel on the one selected feature", async () => {
  act(() => {
    const store = useAppStore.getState();
    store.addLayer(geojsonLayer({ id: "towns", geojson: towns }));
    store.selectLayer("towns");
    store.selectFeatures(["b"]);
  });
  renderMenu();
  fireEvent.click(await openMenu());
  const { ui } = useAppStore.getState();
  assert.equal(ui.similarFeaturesOpen, true);
  assert.deepEqual(ui.similarFeaturesReference, { layerId: "towns", featureId: "b" });
});

it("opens the panel asking for a feature when none is selected", async () => {
  act(() => useAppStore.getState().addLayer(geojsonLayer({ id: "towns", geojson: towns })));
  renderMenu();
  fireEvent.click(await openMenu());
  const { ui } = useAppStore.getState();
  assert.equal(ui.similarFeaturesOpen, true);
  assert.equal(ui.similarFeaturesReference, null);
});

/** Switch the interface to one of the experience-level presets. */
function applyPreset(level: "beginner" | "intermediate"): void {
  const { desktopSettings, setDesktopSettings } = useDesktopSettingsStore.getState();
  setDesktopSettings({
    ...desktopSettings,
    uiProfile: {
      ...DEFAULT_UI_PROFILE_SETTINGS,
      enabled: true,
      level,
      ...presetHiddenSets(level, []),
    },
  });
}

it("is left out of the Beginner interface and shown from Intermediate up", async () => {
  act(() => {
    useAppStore.getState().addLayer(geojsonLayer({ id: "towns", geojson: towns }));
    applyPreset("beginner");
  });
  renderMenu();
  fireEvent.keyDown(screen.getByRole("button", { name: "Edit" }), { key: "Enter" });
  await screen.findByRole("menu");
  assert.equal(screen.queryAllByRole("menuitem", { name: "Find similar features…" }).length, 0);

  act(() => applyPreset("intermediate"));
  assert.ok(screen.getByRole("menuitem", { name: "Find similar features…" }));
});
