import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";

const { EmbeddingAnalyticsDialog } =
  await import("../apps/geolibre-desktop/src/components/processing/EmbeddingAnalyticsDialog");

afterEach(() => {
  useAppStore.getState().setEmbeddingAnalyticsOpen(false);
});

describe("EmbeddingAnalyticsDialog", () => {
  it("runs similarity search and adds ranked output layer to the store", async () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "f1",
          geometry: { type: "Point", coordinates: [-120, 45] },
          properties: { name: "Forest A", emb: [0.95, 0.05, 0], lc: 1 },
        },
        {
          type: "Feature",
          id: "f2",
          geometry: { type: "Point", coordinates: [-120.1, 45.1] },
          properties: { name: "Forest B", emb: [0.92, 0.08, 0.01], lc: 1 },
        },
        {
          type: "Feature",
          id: "f3",
          geometry: { type: "Point", coordinates: [-121, 44] },
          properties: { name: "Lake A", emb: [0.02, 0.98, 0], lc: 2 },
        },
      ],
    };

    const store = useAppStore.getState();
    store.addGeoJsonLayer("Sample Embeddings", fc);
    store.setEmbeddingAnalyticsOpen(true);

    render(createElement(EmbeddingAnalyticsDialog, { mapControllerRef: { current: null } }));

    await waitFor(() => {
      assert.ok(screen.getByText(/3 features with 3-dimensional vectors/i));
    });

    fireEvent.click(screen.getByRole("button", { name: /run analysis/i }));

    await waitFor(() => {
      assert.ok(screen.getAllByText(/Forest B/).length >= 2);
    });

    const beforeCount = useAppStore.getState().layers.length;
    fireEvent.click(screen.getByRole("button", { name: /add output layer/i }));
    assert.equal(useAppStore.getState().layers.length, beforeCount + 1);
  });
});
