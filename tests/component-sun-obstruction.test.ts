/**
 * Component tests for the Terrain obstruction section in the Sun panel
 * (issue #4178).
 */

import { act, fireEvent, i18n, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type { TerrainElevationProvider } from "../packages/processing/src/terrain-source";
import { QuickAnalysisDemError } from "../apps/geolibre-desktop/src/lib/quick-analysis-dem-settings";
import { useDesktopSettingsStore } from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import { DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS } from "../apps/geolibre-desktop/src/lib/quick-analysis-dem-settings";

const { SunObstructionSection } =
  await import("../apps/geolibre-desktop/src/components/panels/SunObstructionSection");

const DAYTIME_MS = Date.UTC(2026, 5, 21, 7, 0, 0);
const NIGHTTIME_MS = Date.UTC(2026, 5, 21, 0, 0, 0);
const ALPS_CENTER: [number, number] = [8.0, 46.5];

function createMapEngineStub(center: [number, number] = ALPS_CENTER) {
  const clickListeners = new Set<(lngLat: [number, number]) => void>();
  const sources = new Map<string, { data: unknown; setData: (next: unknown) => void }>();
  const layers = new Map<string, Record<string, unknown>>();
  const canvas = document.createElement("canvas");
  const mapStub = {
    isStyleLoaded: () => true,
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, spec: { data: unknown }) => {
      const entry = {
        data: spec.data,
        setData(next: unknown) {
          entry.data = next;
        },
      };
      sources.set(id, entry);
    },
    removeSource: (id: string) => {
      sources.delete(id);
    },
    getLayer: (id: string) => layers.get(id),
    addLayer: (layer: { id: string }) => {
      layers.set(layer.id, layer);
    },
    removeLayer: (id: string) => {
      layers.delete(id);
    },
    on: () => {},
    off: () => {},
  };

  return {
    engine: {
      readView: () => ({ center, zoom: 11, bearing: 0, pitch: 0 }),
      onMapClick: (listener: (lngLat: [number, number]) => void) => {
        clickListeners.add(listener);
        return () => {
          clickListeners.delete(listener);
        };
      },
      getRenderSurface: () => ({ getCanvas: () => canvas }),
      getMap: () => mapStub,
      hasCustomTerrainSource: () => false,
      getTerrainCogSource: () => null,
      getTerrainCogSourceName: () => null,
    },
    canvas,
    sources,
    layers,
    emitClick(lngLat: [number, number]) {
      for (const listener of [...clickListeners]) listener(lngLat);
    },
  };
}

afterEach(() => {
  act(() => {
    useAppStore.setState({ layers: [] });
    useDesktopSettingsStore.setState((state) => ({
      desktopSettings: {
        ...state.desktopSettings,
        quickAnalysisDem: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS },
      },
    }));
  });
});

describe("SunObstructionSection", () => {
  it("evaluates visible terrain using map center, disposes provider, and saves provenance layer", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    let resolveCount = 0;
    let disposedCount = 0;
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 13,
      metadata: {
        identifier: "cog",
        urlTemplate: "https://dem.example.com/alps.tif",
      },
      fetchTile: async () => ({
        width: 256,
        height: 256,
        values: new Float32Array(256 * 256).fill(500),
      }),
      dispose: () => {
        disposedCount += 1;
      },
    };

    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: false,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider: async () => {
          resolveCount += 1;
          return provider;
        },
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );

      const resultBox = await screen.findByTestId("sun-obstruction-result");
      assert.equal(resultBox.getAttribute("data-status"), "visible");
      assert.ok(resultBox.textContent?.includes(i18n.t("toolbar.sun.obstruction.status.visible")));
      assert.ok(
        resultBox.textContent?.includes(i18n.t("toolbar.sun.obstruction.source.cog")),
        "renders terrain source provenance",
      );
      assert.ok(
        resultBox.textContent?.includes(i18n.t("toolbar.sun.obstruction.searchRadius")),
        "renders search radius provenance label",
      );
      assert.ok(resultBox.textContent?.includes("25"), "renders 25 km search radius");
      assert.ok(resultBox.textContent?.includes("z13"), "renders sampling resolution zoom");
      assert.equal(resolveCount, 1);
      assert.equal(disposedCount, 0, "provider stays cached while observer and DEM stay active");

      // Save as layer persists full provenance properties without re-fetching terrain.
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.saveLayer") }),
      );
      const savedLayers = useAppStore.getState().layers;
      assert.equal(savedLayers.length, 1);
      const fc = savedLayers[0].geojson;
      assert.ok(fc, "saved layer contains GeoJSON FeatureCollection");
      const obsFeature = fc.features.find((f) => f.properties?.kind === "observer");
      assert.equal(obsFeature?.properties?.status, "visible");
      assert.equal(obsFeature?.properties?.terrain_source, "cog");
      assert.equal(obsFeature?.properties?.analysis_time_iso, new Date(DAYTIME_MS).toISOString());
      assert.equal(obsFeature?.properties?.sampling_zoom, 13);
      assert.equal(resolveCount, 1, "saving layer does not trigger a redundant DEM fetch");
      assert.ok(
        screen
          .getByRole("button", { name: i18n.t("toolbar.sun.obstruction.saved") })
          .hasAttribute("disabled"),
      );
    } finally {
      view.unmount();
    }
    assert.equal(disposedCount, 1, "cached provider disposed on unmount");
    assert.equal(stub.sources.size, 0, "transient overlay cleaned up on unmount");
    assert.equal(stub.layers.size, 0, "transient overlay layers cleaned up on unmount");
  });

  it("picks an observer on the map, reports terrain-blocked, and switches to below-horizon at night", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    let resolveCalls = 0;
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 13,
      metadata: {
        identifier: "terrarium",
        urlTemplate: "https://tiles.example.com/{z}/{x}/{y}.png",
      },
      fetchTile: async (z, x) => {
        const obsX = Math.floor(((ALPS_CENTER[0] + 180) / 360) * Math.pow(2, z));
        return {
          width: 256,
          height: 256,
          values: new Float32Array(256 * 256).fill(x > obsX ? 6_000 : 500),
        };
      },
    };
    const resolveProvider = async () => {
      resolveCalls += 1;
      return provider;
    };

    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: false,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider,
      }),
    );

    try {
      const pickBtn = screen.getByRole("button", {
        name: i18n.t("toolbar.sun.obstruction.pickOnMap"),
      });
      fireEvent.click(pickBtn);
      assert.equal(stub.canvas.style.cursor, "crosshair");

      act(() => {
        stub.emitClick(ALPS_CENTER);
      });
      assert.equal(stub.canvas.style.cursor, "");

      const blockedBox = await screen.findByTestId("sun-obstruction-result");
      assert.equal(blockedBox.getAttribute("data-status"), "terrain-blocked");
      assert.ok(
        blockedBox.textContent?.includes(i18n.t("toolbar.sun.obstruction.status.terrainBlocked")),
      );
      assert.ok(blockedBox.textContent?.includes(i18n.t("toolbar.sun.obstruction.blockingRidge")));
      assert.equal(resolveCalls, 1);

      // Re-render at nighttime: short-circuits to below-horizon without calling resolveProvider.
      view.rerender(
        createElement(SunObstructionSection, {
          dateMs: NIGHTTIME_MS,
          playing: false,
          mapControllerRef: { current: stub.engine as never },
          mapReadyGeneration: 1,
          resolveProvider,
        }),
      );

      await waitFor(() => {
        assert.equal(
          screen.getByTestId("sun-obstruction-result").getAttribute("data-status"),
          "below-horizon",
        );
      });
      assert.equal(resolveCalls, 1, "nighttime does not fetch terrain tiles");
    } finally {
      view.unmount();
    }
  });

  it("reports undetermined with translated error when elevation data or provider fails", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: false,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider: async () => {
          throw new QuickAnalysisDemError("missing-layer", "Missing layer");
        },
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );
      const box = await screen.findByTestId("sun-obstruction-result");
      assert.equal(box.getAttribute("data-status"), "undetermined");
      assert.ok(box.textContent?.includes(i18n.t("toolbar.sun.obstruction.status.undetermined")));
      assert.ok(box.textContent?.includes(i18n.t("quickAnalysis.demError.missingLayer")));

      // Clearing resets the observer and removes the result box.
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.clear") }),
      );
      assert.equal(screen.queryByTestId("sun-obstruction-result"), null);
    } finally {
      view.unmount();
    }
  });

  it("skips live tile fetches while Sun playback is animating and evaluates on pause", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    let resolveCalls = 0;
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 13,
      metadata: {
        identifier: "terrarium",
        urlTemplate: "https://tiles.example.com/{z}/{x}/{y}.png",
      },
      fetchTile: async () => ({
        width: 256,
        height: 256,
        values: new Float32Array(256 * 256).fill(200),
      }),
    };
    const resolveProvider = async () => {
      resolveCalls += 1;
      return provider;
    };

    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: true,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider,
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );
      assert.ok(screen.getByText(i18n.t("toolbar.sun.obstruction.pausedDuringPlayback")));
      assert.equal(resolveCalls, 0);

      view.rerender(
        createElement(SunObstructionSection, {
          dateMs: DAYTIME_MS,
          playing: false,
          mapControllerRef: { current: stub.engine as never },
          mapReadyGeneration: 1,
          resolveProvider,
        }),
      );

      const box = await screen.findByTestId("sun-obstruction-result");
      assert.equal(box.getAttribute("data-status"), "visible");
      assert.equal(resolveCalls, 1);
    } finally {
      view.unmount();
    }
  });

  it("clears the loading spinner when playback starts mid-evaluation", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    let resolvePendingProvider!: (provider: TerrainElevationProvider) => void;
    let disposedCount = 0;
    const resolveProvider = () =>
      new Promise<TerrainElevationProvider>((resolve) => {
        resolvePendingProvider = resolve;
      });

    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: false,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider,
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );
      // Loading indicator is active while the provider promise is in flight.
      assert.ok(screen.getByText(i18n.t("toolbar.sun.obstruction.loading")));

      // Flip playing -> true mid-evaluation: loading spinner must clear immediately.
      view.rerender(
        createElement(SunObstructionSection, {
          dateMs: DAYTIME_MS + 60_000,
          playing: true,
          mapControllerRef: { current: stub.engine as never },
          mapReadyGeneration: 1,
          resolveProvider,
        }),
      );
      assert.equal(screen.queryByText(i18n.t("toolbar.sun.obstruction.loading")), null);
      assert.ok(screen.getByText(i18n.t("toolbar.sun.obstruction.pausedDuringPlayback")));

      // Resolving the earlier in-flight provider must not leak when unmounted.
      resolvePendingProvider({
        tileSize: 256,
        maxZoom: 13,
        metadata: { identifier: "cog", urlTemplate: "https://dem.example.com/alps.tif" },
        fetchTile: async () => ({
          width: 256,
          height: 256,
          values: new Float32Array(256 * 256).fill(500),
        }),
        dispose: () => {
          disposedCount += 1;
        },
      });
      await Promise.resolve();
    } finally {
      view.unmount();
    }
    assert.equal(disposedCount, 1, "in-flight provider disposed after unmount");
  });

  it("debounces rapid paused time scrubs and reuses the cached DEM provider", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    let resolveCalls = 0;
    let tileBatches = 0;
    let disposedCount = 0;
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 13,
      metadata: { identifier: "cog", urlTemplate: "https://dem.example.com/alps.tif" },
      fetchTile: async () => {
        tileBatches += 1;
        return {
          width: 256,
          height: 256,
          values: new Float32Array(256 * 256).fill(400),
        };
      },
      dispose: () => {
        disposedCount += 1;
      },
    };
    const resolveProvider = async () => {
      resolveCalls += 1;
      return provider;
    };

    const mapControllerRef = { current: stub.engine as never };
    const view = render(
      createElement(SunObstructionSection, {
        dateMs: DAYTIME_MS,
        playing: false,
        mapControllerRef,
        mapReadyGeneration: 1,
        resolveProvider,
        dateDebounceMs: 60,
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );
      await screen.findByTestId("sun-obstruction-result");
      assert.equal(resolveCalls, 1);
      const initialFetches = tileBatches;

      // Rapidly scrub through several timestamps within the debounce window.
      const finalDateMs = DAYTIME_MS + 4 * 15 * 60_000;
      for (let step = 1; step <= 4; step += 1) {
        view.rerender(
          createElement(SunObstructionSection, {
            dateMs: DAYTIME_MS + step * 15 * 60_000,
            playing: false,
            mapControllerRef,
            mapReadyGeneration: 1,
            resolveProvider,
            dateDebounceMs: 60,
          }),
        );
      }

      // Immediately after scrubbing, no new fetch has fired yet.
      assert.equal(tileBatches, initialFetches);

      // Once the debounce window elapses, only the final timestamp evaluates and
      // reuses the cached provider without calling resolveProvider again.
      await waitFor(() => {
        const timeEl = screen
          .getByTestId("sun-obstruction-result")
          .querySelector("[data-timestamp-iso]");
        assert.equal(
          timeEl?.getAttribute("data-timestamp-iso"),
          new Date(finalDateMs).toISOString(),
        );
      });
      assert.equal(resolveCalls, 1, "cached DEM provider reused across time scrubs");
      assert.ok(tileBatches > initialFetches, "final scrubbed timestamp evaluated");
      assert.equal(disposedCount, 0);

      // Clearing the observer disposes the cached provider immediately.
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.clear") }),
      );
      assert.equal(disposedCount, 1, "cached provider disposed when observer is cleared");
    } finally {
      view.unmount();
    }
  });

  it("clears the loading spinner when analyzeSunObstruction returns null for non-finite inputs", async () => {
    const stub = createMapEngineStub(ALPS_CENTER);
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 13,
      metadata: {
        identifier: "terrarium",
        urlTemplate: "https://tiles.example.com/{z}/{x}/{y}.png",
      },
      fetchTile: async () => ({
        width: 256,
        height: 256,
        values: new Float32Array(256 * 256).fill(200),
      }),
    };

    const view = render(
      createElement(SunObstructionSection, {
        dateMs: Number.NaN,
        playing: false,
        mapControllerRef: { current: stub.engine as never },
        mapReadyGeneration: 1,
        resolveProvider: async () => provider,
      }),
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("toolbar.sun.obstruction.useMapCenter") }),
      );
      await waitFor(() => {
        assert.equal(Boolean(screen.queryByText(i18n.t("toolbar.sun.obstruction.loading"))), false);
      });
      assert.equal(Boolean(screen.queryByTestId("sun-obstruction-result")), false);
    } finally {
      view.unmount();
    }
  });
});
