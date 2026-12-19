import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { createEmptyProject, DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";

const { OfflineDataPackagePanel } =
  await import("../apps/geolibre-desktop/src/components/layout/OfflineDataPackagePanel");
const { OfflineMapIndicator } =
  await import("../apps/geolibre-desktop/src/components/layout/OfflineMapIndicator");
const { createMemoryOfflineDataPackageStorage, setOfflineDataPackageStorageBackend } =
  await import("../apps/geolibre-desktop/src/lib/offline-data-package-store");
const {
  clearOfflinePackageMissingTiles,
  readOfflinePackageCoverage,
  recordOfflinePackageMissingTile,
  recordOfflinePackageTileLoaded,
} = await import("../apps/geolibre-desktop/src/lib/offline-package-coverage");
const { resetOfflineMapStatus } =
  await import("../apps/geolibre-desktop/src/lib/offline-map-status");
const { registerUnsavedProjectConfirmHandler } =
  await import("../apps/geolibre-desktop/src/lib/unsaved-project-prompt");

function makeFakeEngine(initial: {
  bounds: [number, number, number, number];
  center: [number, number];
  zoom: number;
}) {
  let bounds = initial.bounds;
  let center = initial.center;
  let zoom = initial.zoom;
  const idleListeners = new Set<() => void>();
  const fittedBounds: Array<[number, number, number, number]> = [];
  let drawStartCount = 0;
  let drawDisposeCount = 0;
  let activeDrawCallbacks: {
    onChange?: (extent: [number, number, number, number]) => void;
    onDone?: (extent?: [number, number, number, number]) => void;
    onCancel?: () => void;
  } | null = null;

  const engine = {
    capabilities: { screenOverlays: false },
    getRenderSurface: () => null,
    getViewBounds: () => bounds,
    readView: () => ({ center, zoom, bearing: 0, pitch: 0 }),
    fitBounds: (next: [number, number, number, number]) => {
      fittedBounds.push(next);
    },
    showExtent: () => () => {},
    drawExtent: (options: {
      onChange?: (extent: [number, number, number, number]) => void;
      onDone?: (extent?: [number, number, number, number]) => void;
      onCancel?: () => void;
    }) => {
      drawStartCount += 1;
      activeDrawCallbacks = options;
      return () => {
        drawDisposeCount += 1;
        if (activeDrawCallbacks === options) activeDrawCallbacks = null;
      };
    },
    onCameraIdle: (cb: () => void) => {
      idleListeners.add(cb);
      return () => idleListeners.delete(cb);
    },
  } as unknown as MapEngine;

  return {
    engine,
    fittedBounds,
    getDrawCounts: () => ({ starts: drawStartCount, disposes: drawDisposeCount }),
    emitDrawExtent: (extent: [number, number, number, number]) => {
      activeDrawCallbacks?.onChange?.(extent);
      activeDrawCallbacks?.onDone?.(extent);
    },
    moveTo(next: {
      bounds: [number, number, number, number];
      center: [number, number];
      zoom: number;
    }) {
      bounds = next.bounds;
      center = next.center;
      zoom = next.zoom;
      for (const listener of idleListeners) listener();
    },
  };
}

function makeVectorLayer(id: string, name: string, coords: [number, number]): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 0.85,
    style: { ...DEFAULT_LAYER_STYLE, fillColor: "#22aa55" },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: coords },
          properties: { label: name },
        },
      ],
    },
  };
}

describe("OfflineDataPackagePanel and OfflineMapIndicator components", () => {
  afterEach(() => {
    setOfflineDataPackageStorageBackend(null);
    clearOfflinePackageMissingTiles();
    resetOfflineMapStatus();
    useAppStore.getState().newProject();
  });

  it("displays pre-download summary, reports unsupported layers, creates, opens offline, and deletes a package", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    const project = {
      ...createEmptyProject("Campus Map"),
      layers: [
        makeVectorLayer("buildings", "Buildings", [-122.4, 37.8]),
        {
          id: "live-feed",
          name: "Live Buses",
          type: "streaming" as const,
          source: {},
          visible: true,
          opacity: 1,
          style: { ...DEFAULT_LAYER_STYLE },
          metadata: {},
        },
      ],
    };
    useAppStore.getState().loadProject(project, null, { rememberRecent: false });

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    let closedCount = 0;

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    // Supported layer and unsupported layer are both clearly displayed before downloading.
    assert.ok(screen.getByText("Buildings"));
    const unsupportedBox = screen.getByTestId("offline-package-unsupported-layers");
    assert.ok(unsupportedBox.textContent?.includes("Live Buses"));
    assert.ok(unsupportedBox.textContent?.includes("Live streaming feeds cannot be packaged"));

    // Pre-download summary shows selected count, coverage, and size.
    const summary = screen.getByTestId("offline-package-plan-summary");
    assert.ok(summary.textContent?.includes("1 layer selected"));
    assert.ok(summary.textContent?.includes("km²"));
    assert.ok(summary.textContent?.includes("Estimated size:"));

    // Create the offline package.
    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    const resultCard = await screen.findByTestId("offline-package-result");
    assert.ok(resultCard.textContent?.includes('Saved "Campus Map (Offline)"'));

    // Open offline directly from the result card.
    fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
    await waitFor(() => assert.equal(closedCount, 1));

    const loadedState = useAppStore.getState();
    assert.equal(loadedState.layers.length, 1);
    assert.equal(loadedState.layers[0].name, "Buildings");
    assert.equal(loadedState.layers[0].style.fillColor, "#22aa55");
    assert.equal(loadedState.layers[0].opacity, 0.85);
    const coverage = readOfflinePackageCoverage(loadedState.metadata);
    assert.ok(coverage);
    assert.equal(coverage.name, "Campus Map (Offline)");
    assert.equal(fake.fittedBounds.length, 1);

    // Switch to Saved tab: opened package shows Active badge and warns before deletion.
    const savedTab = screen.getByRole("button", { name: /Saved \(1\)/ });
    fireEvent.click(savedTab);
    await screen.findByTestId("offline-data-package-saved-list");
    assert.ok(screen.getByText("Active"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    assert.ok(screen.getByTestId("offline-package-delete-active-warning"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() =>
      assert.ok(screen.getByText("No offline data packages saved on this device yet.")),
    );
  });

  it("shows coverage indicator when panning outside an active offline package and zooms back on click", async () => {
    const project = {
      ...createEmptyProject("Offline Field Map"),
      layers: [
        {
          id: "tiles",
          name: "Packaged Tiles",
          type: "vector-tiles" as const,
          source: {
            type: "vector",
            tiles: ["geolibre-offline-pkg://tile/odpkg-demo/tiles/{z}/{x}/{y}"],
            minzoom: 0,
            maxzoom: 14,
          },
          visible: true,
          opacity: 1,
          style: { ...DEFAULT_LAYER_STYLE },
          metadata: {},
        },
      ],
      metadata: {
        offlinePackage: {
          packageId: "odpkg-demo",
          name: "Offline Field Map",
          bbox: [-122.5, 37.7, -122.3, 37.9],
          createdAt: "2026-12-18T00:00:00.000Z",
          layerIds: ["tiles"],
        },
      },
    };
    useAppStore.getState().loadProject(project, null, { rememberRecent: false });

    const fake = makeFakeEngine({
      bounds: [-122.45, 37.75, -122.35, 37.85],
      center: [-122.4, 37.8],
      zoom: 12,
    });

    render(
      createElement(OfflineMapIndicator, {
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    // Fully inside coverage: no indicator pill shown.
    assert.equal(screen.queryByTestId("offline-package-coverage-indicator") === null, true);

    // Oversized overlapping viewport (center inside, bounds extend beyond coverage) shows partial pill.
    fake.moveTo({
      bounds: [-122.6, 37.6, -122.2, 38.0],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    const oversizedPill = await screen.findByTestId("offline-package-coverage-indicator");
    assert.ok(oversizedPill.textContent?.includes("Some offline data is unavailable in this view"));

    // Pan completely outside the packaged bbox.
    fake.moveTo({
      bounds: [10, 10, 12, 12],
      center: [11, 11],
      zoom: 12,
    });

    const pill = await screen.findByTestId("offline-package-coverage-indicator");
    assert.ok(pill.textContent?.includes("Outside offline package coverage"));

    // Clicking "Zoom to area" fits the map back to the packaged bbox.
    fireEvent.click(screen.getByRole("button", { name: "Zoom to area" }));
    assert.deepEqual(fake.fittedBounds, [[-122.5, 37.7, -122.3, 37.9]]);

    // Returning inside clears the pill.
    fake.moveTo({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    await waitFor(() =>
      assert.equal(screen.queryByTestId("offline-package-coverage-indicator") === null, true),
    );

    // Missing tile inside the viewport at the active zoom triggers partial coverage pill
    // and stays visible across identical in-bounds idle events; hiding the layer hides
    // the pill, showing it restores the pill, and zooming/loading clears it.
    const sfTile = { layerId: "tiles", z: 12, x: 655, y: 1582 };
    recordOfflinePackageMissingTile("odpkg-demo", sfTile);
    const partialPill = await screen.findByTestId("offline-package-coverage-indicator");
    assert.ok(partialPill.textContent?.includes("Some offline data is unavailable in this view"));
    fake.moveTo({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    assert.equal(screen.queryByTestId("offline-package-coverage-indicator") !== null, true);

    // Hiding the layer excludes its missing tile while retaining evidence for when it is shown again.
    useAppStore.getState().updateLayer("tiles", { visible: false });
    await waitFor(() =>
      assert.equal(screen.queryByTestId("offline-package-coverage-indicator") === null, true),
    );
    useAppStore.getState().updateLayer("tiles", { visible: true });
    await screen.findByTestId("offline-package-coverage-indicator");

    // Zooming to z13 where no z13 tile is missing clears the stale z12 warning.
    fake.moveTo({
      bounds: [-122.45, 37.75, -122.35, 37.85],
      center: [-122.4, 37.8],
      zoom: 13,
    });
    await waitFor(() =>
      assert.equal(screen.queryByTestId("offline-package-coverage-indicator") === null, true),
    );

    // Returning to z12 restores the warning until the tile actually loads.
    fake.moveTo({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    await screen.findByTestId("offline-package-coverage-indicator");

    // Tile successfully loading clears its missing evidence.
    recordOfflinePackageTileLoaded("odpkg-demo", sfTile);
    await waitFor(() =>
      assert.equal(screen.queryByTestId("offline-package-coverage-indicator") === null, true),
    );
  });

  it("shows truncated-layer and failed-layer indicators when an active offline package is incomplete", () => {
    const project = {
      ...createEmptyProject("Truncated Pkg"),
      metadata: {
        offlinePackage: {
          packageId: "odpkg-trunc",
          name: "Truncated Pkg",
          bbox: [-122.5, 37.7, -122.3, 37.9],
          createdAt: "2026-12-18T00:00:00.000Z",
          layerIds: ["roads"],
          truncatedLayers: [{ id: "roads", name: "Roads", featureCount: 5000 }],
          failedLayers: [{ id: "hydrants", name: "Hydrants", code: "layerPackageFailed" }],
        },
      },
    };
    useAppStore.getState().loadProject(project, null, { rememberRecent: false });
    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    render(
      createElement(OfflineMapIndicator, {
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );
    const truncPill = screen.getByTestId("offline-package-truncated-indicator");
    assert.ok(truncPill.textContent?.includes("1 layer was truncated at the download limit"));
    const failedPill = screen.getByTestId("offline-package-failed-indicator");
    assert.ok(failedPill.textContent?.includes("1 layer failed to package"));
  });

  it("prompts before discarding unsaved edits when opening an offline package", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    const project = {
      ...createEmptyProject("Unsaved Work"),
      layers: [makeVectorLayer("sites", "Sites", [-122.4, 37.8])],
    };
    useAppStore.getState().loadProject(project, null, { rememberRecent: false });

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    let closedCount = 0;

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    await screen.findByTestId("offline-package-result");

    // Cancel unsaved-changes prompt: active project must remain untouched and panel stay open.
    let promptCalls = 0;
    const unregisterDeny = registerUnsavedProjectConfirmHandler(async () => {
      promptCalls += 1;
      return false;
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      await waitFor(() => assert.equal(promptCalls, 1));
      assert.equal(closedCount, 0);
      assert.equal(useAppStore.getState().projectName, "Unsaved Work");
    } finally {
      unregisterDeny();
    }

    // Confirming allows opening the offline package.
    const unregisterAllow = registerUnsavedProjectConfirmHandler(async () => {
      promptCalls += 1;
      return true;
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      await waitFor(() => assert.equal(closedCount, 1));
      assert.equal(promptCalls, 2);
      assert.equal(useAppStore.getState().projectName, "Unsaved Work (Offline)");
    } finally {
      unregisterAllow();
    }
  });

  it("enforces export:data capability gate, stops drawing on tab switch, and preserves localFileReloadable features", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    const localLayer: GeoLibreLayer = {
      ...makeVectorLayer("local-gj", "Local Parcels", [-122.4, 37.8]),
      sourcePath: "/data/parcels.geojson",
      metadata: { localFileReloadable: true },
    };
    useAppStore
      .getState()
      .loadProject({ ...createEmptyProject("Desktop Local"), layers: [localLayer] }, null, {
        rememberRecent: false,
      });

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });

    // When deployment withdraws export:data, create is denied and disabled.
    const prevCaps = useAppStore.getState().deploymentCapabilities;
    const withoutExport = new Set(prevCaps);
    withoutExport.delete("export:data");
    useAppStore.setState({ deploymentCapabilities: withoutExport });

    try {
      const { unmount } = render(
        createElement(OfflineDataPackagePanel, {
          open: true,
          onClose: () => {},
          mapControllerRef: { current: fake.engine },
          mapReadyGeneration: 1,
        }),
      );
      assert.ok(screen.getByTestId("offline-package-export-denied"));
      const createBtn = screen.getByRole("button", {
        name: "Create offline package",
      }) as HTMLButtonElement;
      assert.equal(createBtn.disabled, true);
      unmount();
    } finally {
      useAppStore.setState({ deploymentCapabilities: prevCaps });
    }

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {},
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    // Switching away from Create tab stops active extent drawing, and Create is disabled while drawing.
    fireEvent.click(screen.getByRole("button", { name: "Draw area" }));
    assert.equal(fake.getDrawCounts().starts, 1);
    assert.equal(
      (screen.getByRole("button", { name: "Create offline package" }) as HTMLButtonElement)
        .disabled,
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: /Saved \(0\)/ }));
    assert.equal(fake.getDrawCounts().disposes, 1);
    fireEvent.click(screen.getByRole("button", { name: "Create package" }));

    // Packaging a localFileReloadable layer retains its loaded GeoJSON features.
    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    await screen.findByTestId("offline-package-result");
    const saved = await storage.listSummaries();
    assert.equal(saved.length, 1);
    const stored = await storage.getPackage(saved[0].id);
    assert.equal(stored?.project.layers.length, 1);
    assert.equal(stored?.project.layers[0].geojson?.features.length, 1);
    assert.equal(stored?.project.layers[0].metadata.localFileReloadable, undefined);
  });

  it("checks attribute drafts and project generation before replacing the project on open", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    useAppStore.getState().loadProject(
      {
        ...createEmptyProject("Draft Guard"),
        layers: [makeVectorLayer("sites", "Sites", [-122.4, 37.8])],
      },
      null,
      { rememberRecent: false },
    );

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    let closedCount = 0;

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    await screen.findByTestId("offline-package-result");

    // Seed an attribute table draft and reject window.confirm: project must not be replaced.
    const prevUi = useAppStore.getState().ui;
    useAppStore.setState({
      ui: {
        ...prevUi,
        attributeTableDrafts: { sites: { edits: {} } as unknown as never },
      },
    });
    const origConfirm = window.confirm;
    let confirmCalls = 0;
    window.confirm = () => {
      confirmCalls += 1;
      return false;
    };
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      await waitFor(() => assert.equal(confirmCalls, 1));
      assert.equal(closedCount, 0);
      assert.equal(useAppStore.getState().projectName, "Draft Guard");
    } finally {
      window.confirm = origConfirm;
      useAppStore.setState({ ui: prevUi });
    }

    // If another tab deletes the package while paused at the unsaved-project prompt,
    // reopening re-verifies storage and surfaces packageNotFound instead of replacing the workspace.
    const savedBefore = await storage.listSummaries();
    assert.equal(savedBefore.length, 1);
    const unregisterDeleteDuringPrompt = registerUnsavedProjectConfirmHandler(async () => {
      await storage.deletePackage(savedBefore[0].id);
      return true;
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      const alertBox = await screen.findByRole("alert");
      assert.ok(alertBox.textContent?.includes("Package data was not found"));
      assert.equal(closedCount, 0);
      assert.equal(useAppStore.getState().projectName, "Draft Guard");
    } finally {
      unregisterDeleteDuringPrompt();
    }
  });

  it("shows Saved-list storage read errors with retry and warns when packaging tile layers in Mapbox", async () => {
    const baseStorage = createMemoryOfflineDataPackageStorage();
    let failListing = true;
    setOfflineDataPackageStorageBackend({
      ...baseStorage,
      listSummaries: async () => {
        if (failListing) throw new Error("IndexedDB blocked");
        return baseStorage.listSummaries();
      },
    });

    useAppStore.getState().loadProject(
      {
        ...createEmptyProject("Mapbox Tiles"),
        primaryRenderer: "mapbox",
        layers: [
          {
            id: "xyz",
            name: "Imagery",
            type: "xyz",
            source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
            visible: true,
            opacity: 1,
            style: { ...DEFAULT_LAYER_STYLE },
            metadata: {},
          },
        ],
      },
      null,
      { rememberRecent: false },
    );

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {},
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    // Mapbox workspace warns that packaged tile layers will open in MapLibre.
    assert.ok(screen.getByTestId("offline-package-maplibre-renderer-notice"));

    // Saved tab shows storage error with Retry instead of a false empty state.
    fireEvent.click(screen.getByRole("button", { name: /Saved/ }));
    const errBox = await screen.findByTestId("offline-data-package-saved-error");
    assert.ok(errBox.textContent?.includes("IndexedDB blocked"));
    failListing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      assert.ok(screen.getByText("No offline data packages saved on this device yet.")),
    );
  });

  it("rechecks unsaved project edits and project generation during the final package read", async () => {
    const baseStorage = createMemoryOfflineDataPackageStorage();
    let getCallCount = 0;
    let releaseRead: (() => void) | null = null;
    let pauseOnGetCall = -1;
    setOfflineDataPackageStorageBackend({
      ...baseStorage,
      getPackage: async (id) => {
        getCallCount += 1;
        if (getCallCount === pauseOnGetCall) {
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return baseStorage.getPackage(id);
      },
    });

    useAppStore.getState().loadProject(
      {
        ...createEmptyProject("Clean Workspace"),
        layers: [makeVectorLayer("sites", "Sites", [-122.4, 37.8])],
      },
      null,
      { rememberRecent: false },
    );

    const fake = makeFakeEngine({
      bounds: [-122.5, 37.7, -122.3, 37.9],
      center: [-122.4, 37.8],
      zoom: 12,
    });
    let closedCount = 0;
    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    await screen.findByTestId("offline-package-result");

    // 1. Rename project during the final verification read (isDirty flips without advancing projectGeneration).
    let confirmCalls = 0;
    const unregisterConfirm = registerUnsavedProjectConfirmHandler(async () => {
      confirmCalls += 1;
      // First pass: clean project, passes without prompting. Second pass after rename: user cancels.
      return !useAppStore.getState().isDirty;
    });
    try {
      getCallCount = 0;
      pauseOnGetCall = 2;
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      await waitFor(() => assert.ok(releaseRead !== null));
      useAppStore.getState().setProjectName("Renamed Mid-Read");
      const release = releaseRead!;
      releaseRead = null;
      release();
      await waitFor(() => assert.equal(confirmCalls, 2));
      assert.equal(useAppStore.getState().projectName, "Renamed Mid-Read");
      assert.equal(useAppStore.getState().isDirty, true);
      assert.equal(closedCount, 0);
    } finally {
      unregisterConfirm();
    }

    // 2. Replace current project while final read is paused and package remains present: generation guard aborts open.
    const unregisterAllow = registerUnsavedProjectConfirmHandler(async () => true);
    try {
      getCallCount = 0;
      pauseOnGetCall = 2;
      fireEvent.click(screen.getByRole("button", { name: "Open offline now" }));
      await waitFor(() => assert.ok(releaseRead !== null));
      useAppStore.getState().loadProject(createEmptyProject("Newer Project"), null, {
        rememberRecent: false,
      });
      const release = releaseRead!;
      releaseRead = null;
      release();
      await waitFor(() =>
        assert.equal(
          (screen.getByRole("button", { name: "Open offline now" }) as HTMLButtonElement).disabled,
          false,
        ),
      );
      assert.equal(useAppStore.getState().projectName, "Newer Project");
      assert.equal(closedCount, 0);
    } finally {
      unregisterAllow();
    }
  });

  it("rejects antimeridian draws, finishes creation before Saved refresh, shows Saved loading, renders singular tile count, and lists no-package failures", async () => {
    const baseStorage = createMemoryOfflineDataPackageStorage();
    const releaseListRef: { current: (() => void) | null } = { current: null };
    let holdListing = true;
    setOfflineDataPackageStorageBackend({
      ...baseStorage,
      listSummaries: async () => {
        if (holdListing) {
          await new Promise<void>((resolve) => {
            releaseListRef.current = resolve;
          });
        }
        return baseStorage.listSummaries();
      },
    });

    useAppStore.getState().loadProject(
      {
        ...createEmptyProject("Edge UI"),
        layers: [
          makeVectorLayer("sites", "Sites", [0, 0]),
          {
            id: "xyz-1",
            name: "Imagery 1",
            type: "xyz",
            source: {
              type: "raster",
              tiles: ["https://tiles1.example.com/{z}/{x}/{y}.png"],
              minzoom: 0,
              maxzoom: 0,
            },
            visible: true,
            opacity: 1,
            style: { ...DEFAULT_LAYER_STYLE },
            metadata: {},
          },
          {
            id: "xyz-2",
            name: "Imagery 2",
            type: "xyz",
            source: {
              type: "raster",
              tiles: ["https://tiles2.example.com/{z}/{x}/{y}.png"],
              minzoom: 0,
              maxzoom: 0,
            },
            visible: true,
            opacity: 1,
            style: { ...DEFAULT_LAYER_STYLE },
            metadata: {},
          },
        ],
      },
      null,
      { rememberRecent: false },
    );

    const fake = makeFakeEngine({
      bounds: [-1, -1, 1, 1],
      center: [0, 0],
      zoom: 0,
    });

    render(
      createElement(OfflineDataPackagePanel, {
        open: true,
        onClose: () => {},
        mapControllerRef: { current: fake.engine },
        mapReadyGeneration: 1,
      }),
    );

    // 1. Saved tab renders loading state while initial listSummaries() is pending.
    fireEvent.click(screen.getByRole("button", { name: /Saved/ }));
    assert.ok(screen.getByTestId("offline-data-package-saved-loading"));
    fireEvent.click(screen.getByRole("button", { name: "Create package" }));

    // 2. Antimeridian draw is rejected with a translated explanation instead of clipping to 180.
    fireEvent.click(screen.getByRole("button", { name: "Draw area" }));
    fake.emitDrawExtent([179, 10, 181, 11]);
    const antimeridianAlert = await screen.findByRole("alert");
    assert.ok(antimeridianAlert.textContent?.includes("antimeridian"));
    assert.equal(Number((screen.getByLabelText("East") as HTMLInputElement).value), 1);

    // 3. Singular tile breakdown ("1 tile", not "1 tiles") when one 1-tile layer is selected.
    fireEvent.click(screen.getByLabelText(/Imagery 2/));
    await waitFor(() => assert.ok(screen.getByText(/\(1 tile\)/)));

    // 4. Creation ends running state independently of pending listSummaries() refresh.
    fireEvent.click(screen.getByLabelText(/Imagery 1/));
    fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
    await screen.findByTestId("offline-package-result");
    assert.equal(screen.queryByRole("button", { name: "Cancel" }), null);
    assert.equal(
      (screen.getByRole("button", { name: "Open offline now" }) as HTMLButtonElement).disabled,
      false,
    );
    holdListing = false;
    releaseListRef.current?.();

    // 5. When both tile layers fail and no package is saved, both failures are rendered without a success card.
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("Down", { status: 503 })) as typeof fetch;
    try {
      fireEvent.click(screen.getByLabelText(/Sites/));
      fireEvent.click(screen.getByLabelText(/Imagery 1/));
      fireEvent.click(screen.getByLabelText(/Imagery 2/));
      fireEvent.click(screen.getByRole("button", { name: "Create offline package" }));
      const failList = await screen.findByTestId("offline-package-error-failures");
      assert.ok(failList.textContent?.includes("Imagery 1"));
      assert.ok(failList.textContent?.includes("Imagery 2"));
      assert.equal(screen.queryByTestId("offline-package-result"), null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
