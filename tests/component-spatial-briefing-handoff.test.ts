import { act, fireEvent, render, screen } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { useAppStore, type GeoLibreLayer } from "@geolibre/core";

const { AssistantPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/AssistantPanel");
const {
  ASSISTANT_BRIEFING_EVENT,
  consumePendingAssistantBriefing,
  consumePendingAssistantPrompt,
  requestAssistantBriefing,
} = await import("../apps/geolibre-desktop/src/lib/assistant-prompt-request");
const { buildAreaBriefing } = await import("../apps/geolibre-desktop/src/lib/spatial-briefing");

type RuntimeEnvWindow = { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> };

function configureProvider() {
  (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
    OLLAMA_HOST: "127.0.0.1:11434",
  };
}

const sampleLayer = {
  id: "stations",
  name: "Weather Stations",
  type: "geojson",
  visible: true,
  opacity: 1,
  geojson: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-122.4, 37.78] },
        properties: { site: "SF-1", temp_c: 18 },
      },
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-122.401, 37.781] },
        properties: { site: "SF-2", temp_c: 22 },
      },
    ],
  },
} as unknown as GeoLibreLayer;

afterEach(() => {
  delete (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__;
  consumePendingAssistantPrompt();
  consumePendingAssistantBriefing();
  useAppStore.setState({ layers: [] });
});

describe("spatial briefing assistant hand-off", () => {
  it("parks a briefing, announces it, and consumes it once", () => {
    let announced = 0;
    const onEvent = () => {
      announced += 1;
    };
    window.addEventListener(ASSISTANT_BRIEFING_EVENT, onEvent);
    try {
      const briefing = buildAreaBriefing([-122.4, 37.78], 1500, [sampleLayer]);
      requestAssistantBriefing(briefing);
      assert.equal(announced, 1);
      assert.equal(consumePendingAssistantBriefing(), briefing);
      assert.equal(consumePendingAssistantBriefing(), null);
    } finally {
      window.removeEventListener(ASSISTANT_BRIEFING_EVENT, onEvent);
    }
  });

  it("renders previewCards with numeric summaries and stages promptMarkdown in AssistantPanel", () => {
    configureProvider();
    const briefing = buildAreaBriefing([-122.4, 37.78], 1500, [sampleLayer]);
    requestAssistantBriefing(briefing);

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));

    const card = screen.getByTestId("spatial-briefing-card");
    assert.ok(card.textContent?.includes("Area Overview"));
    assert.ok(card.textContent?.includes("Numeric Summaries"));
    assert.ok(card.textContent?.includes("temp_c"));
    assert.ok(card.textContent?.includes("40")); // sum = 18 + 22

    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    assert.equal(composer.value, briefing.promptMarkdown);
    assert.match(composer.value, /temp_c: count=2, min=18, mean=20, max=22, sum=40/);

    // Dismissing hides the preview card while keeping the composer usable
    fireEvent.click(screen.getByRole("button", { name: "Dismiss area briefing" }));
    assert.equal(screen.queryByTestId("spatial-briefing-card"), null);
  });

  it("builds a briefing around the current map center from the AssistantPanel trigger", () => {
    configureProvider();
    useAppStore.setState({
      layers: [sampleLayer],
      mapView: { center: [-122.4, 37.78], zoom: 13, bearing: 0, pitch: 0 },
    });

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    assert.equal(screen.queryByTestId("spatial-briefing-card"), null);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Explain area" }));
    });

    const card = screen.getByTestId("spatial-briefing-card");
    assert.ok(card.textContent?.includes("Weather Stations"));
    assert.ok(card.textContent?.includes("Numeric summaries"));
  });
});
