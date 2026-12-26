import { act, i18n, mockFetch, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { renderHook } from "@testing-library/react";
import type { GeoLibreLayer } from "@geolibre/core";
import type { MapControllerRef } from "../apps/geolibre-desktop/src/components/layout/toolbar/constants";
import {
  clearDiagnostics,
  getDiagnosticsSnapshot,
  installDiagnosticsCapture,
} from "../apps/geolibre-desktop/src/lib/diagnostics";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { useLineOfSightTool } from "../apps/geolibre-desktop/src/lib/line-of-sight-store";
import { DEFAULT_POPUP_RANK_LABELS } from "../packages/map/src/feature-popup";

const { identifyAllLabels, useIdentifyAllLabels } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useIdentifyAllLabels");
const { projectReadyGeneration, useProjectReadyMarkers } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useProjectReadyMarkers");
const { useMapDiagnosticEvents } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useMapDiagnosticEvents");
const { usePluginRegistryPrefetch } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePluginRegistryPrefetch");
const { useKnowledgeLineOfSightExclusivity } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useKnowledgeLineOfSightExclusivity");
const { useProjectUrlSettled } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useProjectUrlSettled");
const { useDynamicalArrows } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useDynamicalArrows");

const t = i18n.t.bind(i18n);

afterEach(() => {
  clearNotifications();
  clearDiagnostics();
  window.history.replaceState(null, "", "/");
});

describe("identify-all labels", () => {
  it("translates the static strings and interpolates counts and indexes", () => {
    const labels = identifyAllLabels(t);
    assert.equal(labels.pixel, t("map.identifyAll.pixel"));
    assert.equal(labels.photo.close, t("map.identifyAll.photoClose"));
    assert.equal(labels.title(3), t("map.identifyAll.title", { count: 3 }));
    assert.equal(labels.pixelBand(2), t("map.identifyAll.pixelBand", { index: 2 }));
    assert.equal(labels.featureFallback(7), t("map.identifyAll.featureFallback", { index: 7 }));
    assert.equal(labels.resultCount(1), t("map.identifyAll.resultCount", { count: 1 }));
  });

  it("words a ranked popup field's place", () => {
    const { rank } = identifyAllLabels(t);
    assert.equal(rank.position(12, 67, "highest"), "12th highest of 67");
    assert.equal(rank.position(3, 67, "lowest"), "3rd lowest of 67");
    assert.equal(rank.position(1, 67, "highest"), "Highest of 67");
    assert.equal(rank.position(1, 67, "lowest"), "Lowest of 67");
    assert.equal(rank.position(1234, 5000, "highest"), "1,234th highest of 5,000");
    assert.equal(
      rank.tied(rank.position(2, 67, "highest"), 1),
      "2nd highest of 67, tied with 1 other",
    );
    assert.equal(
      rank.tied(rank.position(2, 5000, "lowest"), 1500),
      "2nd lowest of 5,000, tied with 1,500 others",
    );
  });

  it("matches the English wording the map falls back to without a translator", () => {
    // The map package cannot import the catalog, so it carries its own English
    // for the popup. The two must not drift apart.
    const { rank } = identifyAllLabels(t);
    const places = [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112, 1234];
    for (const order of ["highest", "lowest"] as const) {
      for (const place of places) {
        const expected = DEFAULT_POPUP_RANK_LABELS.position(place, 5000, order);
        assert.equal(rank.position(place, 5000, order), expected);
        for (const others of [1, 2, 1500]) {
          assert.equal(
            rank.tied(expected, others),
            DEFAULT_POPUP_RANK_LABELS.tied(expected, others),
          );
        }
      }
    }
  });

  it("keeps the same object across renders until the translator changes", () => {
    const { result, rerender } = renderHook(({ translate }) => useIdentifyAllLabels(translate), {
      initialProps: { translate: t },
    });
    const first = result.current;
    rerender({ translate: t });
    assert.equal(result.current, first);
    const other = ((key: string) => `x:${key}`) as unknown as typeof t;
    rerender({ translate: other });
    assert.notEqual(result.current, first);
    assert.equal(result.current.pixel, "x:map.identifyAll.pixel");
  });
});

describe("project ready markers", () => {
  const ready = {
    projectGeneration: 4,
    externalPluginsReady: true,
    pendingTrustCount: 0,
    restoredProjectGeneration: 4,
  };

  it("is ready only once plugins load, trust settles and this generation restored", () => {
    assert.equal(projectReadyGeneration(ready), "4");
    assert.equal(projectReadyGeneration({ ...ready, externalPluginsReady: false }), "");
    assert.equal(projectReadyGeneration({ ...ready, pendingTrustCount: 1 }), "");
    assert.equal(projectReadyGeneration({ ...ready, restoredProjectGeneration: 3 }), "");
    assert.equal(projectReadyGeneration({ ...ready, restoredProjectGeneration: null }), "");
  });

  it("publishes both generations on the root element and clears them on unmount", () => {
    const root = document.documentElement;
    const { rerender, unmount } = renderHook((state) => useProjectReadyMarkers(state), {
      initialProps: { ...ready, pendingTrustCount: 1 },
    });
    assert.equal(root.dataset.geolibreProjectGeneration, "4");
    assert.equal(root.dataset.geolibreProjectReadyGeneration, "");
    rerender(ready);
    assert.equal(root.dataset.geolibreProjectReadyGeneration, "4");
    rerender({ ...ready, projectGeneration: 5 });
    assert.equal(root.dataset.geolibreProjectGeneration, "5");
    assert.equal(root.dataset.geolibreProjectReadyGeneration, "");
    unmount();
    assert.equal(root.dataset.geolibreProjectGeneration, undefined);
    assert.equal(root.dataset.geolibreProjectReadyGeneration, undefined);
  });
});

describe("map diagnostic events", () => {
  const layers = [
    { id: "roads", name: "Roads", source: { type: "geojson" } },
    {
      id: "xyz",
      name: "Imagery",
      source: { tiles: ["https://tiles.example.com/v1/{z}/{x}/{y}.png"] },
    },
    {
      id: "xyz2",
      name: "Imagery 2",
      source: { tiles: ["https://tiles.example.com/v2/{z}/{x}/{y}.png"] },
    },
  ] as unknown as GeoLibreLayer[];
  const notifications = () => useNotificationStore.getState().notifications;

  it("records every event in Diagnostics but toasts a layer only once", () => {
    useAppStore.setState({ layers });
    const { result } = renderHook(() => useMapDiagnosticEvents(t));
    act(() => {
      result.current({ message: "boom", source: "cesium", layerId: "roads", status: 500 });
      result.current({ message: "again", source: "cesium", layerId: "roads", status: 500 });
      result.current({ message: "throttled", source: "cesium", layerId: "xyz", status: 429 });
    });
    // Diagnostics lists the newest record first.
    const records = getDiagnosticsSnapshot()
      .records.filter((r) => r.category === "map")
      .reverse();
    assert.deepEqual(
      records.map((r) => [r.message, r.level]),
      [
        ["boom", "error"],
        ["again", "error"],
        ["throttled", "warning"],
      ],
    );
    assert.deepEqual(
      notifications().map((n) => n.kind),
      ["error", "warning"],
    );
    assert.match(notifications()[0]!.message, /Roads/);
    // The error toast links the Diagnostics record it was written for.
    assert.equal(notifications()[0]!.diagnostic?.message, "boom");
  });

  it("follows tile responses only while mounted", async () => {
    useAppStore.setState({ layers });
    const realFetch = globalThis.fetch;
    mockFetch(async () => new Response("", { status: 403 }));
    const uninstall = installDiagnosticsCapture();
    try {
      const { unmount } = renderHook(() => useMapDiagnosticEvents(t));
      await fetch("https://tiles.example.com/v1/1/0/0.png");
      assert.equal(notifications().length, 1);
      assert.equal(notifications()[0]!.kind, "warning");
      unmount();
      clearNotifications();
      // "xyz2" has not been notified yet, so a retained observer would toast.
      await fetch("https://tiles.example.com/v2/1/0/1.png");
      assert.equal(notifications().length, 0);
    } finally {
      uninstall();
      globalThis.fetch = realFetch;
    }
  });
});

describe("plugin registry prefetch", () => {
  it("fetches the registry when plugins can be installed and aborts on unmount", async () => {
    const signals: AbortSignal[] = [];
    // Pending until aborted, then rejecting the way a real fetch does, so the
    // registry's own timeout is cleared.
    mockFetch(async (_input, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        }),
      );
    });
    const { unmount } = renderHook(() => usePluginRegistryPrefetch());
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.aborted, false);
    unmount();
    assert.equal(signals[0]!.aborted, true);
  });

  it("skips the fetch when the deployment disables plugin installation", () => {
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      return new Response("{}");
    });
    useAppStore.getState().setDeploymentCapabilities([]);
    renderHook(() => usePluginRegistryPrefetch());
    assert.equal(calls, 0);
  });

  it("swallows a failed fetch", async () => {
    let calls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      mockFetch(async () => {
        calls += 1;
        return new Response("nope", { status: 500 });
      });
      renderHook(() => usePluginRegistryPrefetch());
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(calls, 1);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("wind arrows", () => {
  it("reads them while the project has such a layer and the map draws arrows", async () => {
    // Every read starts at the catalog, which fails here: the layer then says so.
    let reads = 0;
    mockFetch(async () => {
      reads += 1;
      return new Response("", { status: 503 });
    });
    const logged = mock.method(console, "error", () => {});
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
    const moveTo = async (lng: number) => {
      const { setMapView } = useAppStore.getState();
      act(() => setMapView({ center: [lng, 0], zoom: 5, bbox: [lng - 9, -5, lng + 9, 5] }));
      await settled();
    };
    const store = useAppStore.getState();
    const controllerRef = { current: null };
    const { rerender, unmount } = renderHook(
      ({ generation }) => useDynamicalArrows(controllerRef, generation),
      { initialProps: { generation: 1 } },
    );
    await moveTo(0);
    assert.equal(reads, 0);

    let layerId = "";
    act(() => {
      const slice = { init_time: 0, lead_time: 0 };
      const dynamicalArrows = { dataset: "gfs", variable: "wind_u_10m", slice };
      const none = { type: "FeatureCollection" as const, features: [] };
      layerId = store.addGeoJsonLayer("Wind", none, undefined, null, {
        metadata: { dynamicalArrows },
      });
    });
    const failure = () =>
      useAppStore.getState().layers.find(({ id }) => id === layerId)?.connection?.lastError;
    await waitFor(() => assert.match(failure() ?? "", /Could not read the arrows/));
    assert.equal(reads, 1);
    await moveTo(40);
    assert.equal(reads, 2);

    act(() => store.setPrimaryRenderer("cesium"));
    await moveTo(80);
    assert.equal(reads, 2, "the 3D globe draws no arrows");
    act(() => store.setPrimaryRenderer("mapbox"));
    await settled();
    assert.equal(reads, 3);
    rerender({ generation: 2 });
    await settled();
    assert.equal(reads, 4, "a new map can have another scale");

    unmount();
    await moveTo(120);
    assert.equal(reads, 4);
    logged.mock.restore();
  });

  it("draws winds as moving lines on the map there is now, if its renderer can", async () => {
    mockFetch(async () => new Response("", { status: 503 }));
    const logged = mock.method(console, "error", () => {});
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
    /** A map that knows who waits for its terrain to change, as moving lines do. */
    const newMap = () => {
      const waiting = new Set<unknown>();
      return {
        waiting,
        getTerrain: () => null,
        on: (_event: string, listener: unknown) => waiting.add(listener),
        off: (_event: string, listener: unknown) => waiting.delete(listener),
      };
    };
    let map = newMap();
    const engine = { getMap: () => map };
    const controllerRef = { current: engine } as unknown as MapControllerRef;
    const store = useAppStore.getState();
    act(() => {
      store.setPrimaryRenderer("maplibre");
      const dynamicalArrows = { dataset: "gfs", variable: "wind_u_10m", slice: {}, moving: true };
      const none = { type: "FeatureCollection" as const, features: [] };
      store.addGeoJsonLayer("Wind", none, undefined, null, { metadata: { dynamicalArrows } });
    });
    const { rerender, unmount } = renderHook(
      ({ generation }) => useDynamicalArrows(controllerRef, generation),
      { initialProps: { generation: 1 } },
    );
    await waitFor(() => assert.equal(map.waiting.size, 1));

    const before = map;
    map = newMap();
    rerender({ generation: 2 });
    await waitFor(() => assert.equal(map.waiting.size, 1));
    assert.equal(before.waiting.size, 0);

    // Mapbox has arrows too, but its custom layers are not MapLibre's.
    act(() => store.setPrimaryRenderer("mapbox"));
    await settled();
    assert.equal(map.waiting.size, 0);
    unmount();
    logged.mock.restore();
  });
});

describe("knowledge card and Line of Sight", () => {
  it("closes whichever was open first when the other opens", () => {
    const setPlace: Array<unknown> = [];
    const closeLineOfSight = useLineOfSightTool.getState().closeLineOfSight;
    let closed = 0;
    useLineOfSightTool.setState({
      request: 0,
      closeLineOfSight: () => {
        closed += 1;
      },
    });
    try {
      const { rerender } = renderHook(
        ({ place }) => useKnowledgeLineOfSightExclusivity(place, (next) => setPlace.push(next)),
        { initialProps: { place: null as { lat: number; lng: number } | null } },
      );
      assert.deepEqual(setPlace, []);
      assert.equal(closed, 0);
      act(() => useLineOfSightTool.setState({ request: 1 }));
      assert.deepEqual(setPlace, [null]);
      rerender({ place: { lat: 1, lng: 2 } });
      assert.equal(closed, 1);
    } finally {
      useLineOfSightTool.setState({ request: 0, closeLineOfSight });
    }
  });
});

describe("project URL settled", () => {
  it("is settled at once without a ?url= project", () => {
    const { result } = renderHook(() => useProjectUrlSettled(undefined));
    assert.equal(result.current, true);
  });

  it("waits for the ?url= project, then stays settled when the loader idles", () => {
    window.history.replaceState(null, "", "/?url=https://example.com/p.geolibre.json");
    const { result, rerender } = renderHook(({ state }) => useProjectUrlSettled(state), {
      initialProps: { state: { status: "loading" } as never },
    });
    assert.equal(result.current, false);
    rerender({ state: { status: "loaded" } as never });
    assert.equal(result.current, true);
    rerender({ state: { status: "idle" } as never });
    assert.equal(result.current, true);
  });

  it("treats a failed ?url= load as settled", () => {
    window.history.replaceState(null, "", "/?url=https://example.com/p.geolibre.json");
    const { result } = renderHook(() => useProjectUrlSettled({ status: "error" } as never));
    assert.equal(result.current, true);
  });
});
