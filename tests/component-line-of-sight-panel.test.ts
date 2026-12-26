import { act, fireEvent, i18n, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";

const { LineOfSightPanel } =
  await import("../apps/geolibre-desktop/src/components/layout/LineOfSightPanel");
const { useLineOfSightTool } = await import("../apps/geolibre-desktop/src/lib/line-of-sight-store");

function renderPanel() {
  render(
    createElement(LineOfSightPanel, {
      mapControllerRef: { current: null },
      mapReadyGeneration: 0,
    }),
  );
}

const heading = () => screen.queryByRole("heading", { name: i18n.t("lineOfSight.title") });

describe("LineOfSightPanel", () => {
  afterEach(() => act(() => useLineOfSightTool.getState().closeLineOfSight()));

  it("starts from the point it was opened with and clears it", () => {
    useAppStore.setState({ primaryRenderer: "maplibre" });
    useLineOfSightTool.getState().openLineOfSight({ lng: 11, lat: 47 });
    renderPanel();

    assert.ok(screen.getByText(i18n.t("lineOfSight.pickTarget")));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("lineOfSight.clear") }));
    assert.ok(screen.getByText(i18n.t("lineOfSight.pickObserver")));

    fireEvent.click(screen.getByRole("button", { name: i18n.t("lineOfSight.close") }));
    assert.equal(useLineOfSightTool.getState().open, false);
    assert.equal(heading(), null);
  });

  it("closes on a renderer without a MapLibre map", () => {
    useAppStore.setState({ primaryRenderer: "cesium" });
    useLineOfSightTool.getState().openLineOfSight();
    renderPanel();

    assert.equal(heading(), null);
    assert.equal(useLineOfSightTool.getState().open, false);
  });
});
