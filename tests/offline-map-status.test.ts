import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  claimOfflineSourceDiagnostic,
  dismissOfflineMapNotice,
  getOfflineMapStatusSnapshot,
  isLocalOrCustomUrl,
  isOfflineNetworkMapEvent,
  markOfflineMapUnavailable,
  resetOfflineMapStatus,
  subscribeOfflineMapStatus,
} from "../apps/geolibre-desktop/src/lib/offline-map-status";

type Listener = () => void;

describe("offline-map-status", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let onlineState = true;
  let windowListeners: Map<string, Set<Listener>>;

  const setOnline = (value: boolean) => {
    onlineState = value;
  };

  const dispatchWindowEvent = (type: "online" | "offline") => {
    setOnline(type === "online");
    for (const listener of [...(windowListeners.get(type) ?? [])]) {
      listener();
    }
  };

  beforeEach(() => {
    onlineState = true;
    windowListeners = new Map();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      get: () => ({ onLine: onlineState }),
    });
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, listener: Listener) => {
        const bucket = windowListeners.get(type) ?? new Set<Listener>();
        bucket.add(listener);
        windowListeners.set(type, bucket);
      },
      removeEventListener: (type: string, listener: Listener) => {
        windowListeners.get(type)?.delete(listener);
      },
    };
    resetOfflineMapStatus();
  });

  afterEach(() => {
    resetOfflineMapStatus();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("identifies local and custom protocol URLs separately from remote tile URLs", () => {
    assert.equal(isLocalOrCustomUrl("pmtiles://local-archive/1/2/3.mvt"), true);
    assert.equal(isLocalOrCustomUrl("local-vector://layer-1/5/10/12.pbf"), true);
    assert.equal(isLocalOrCustomUrl("http://localhost:8080/tiles/1/2/3.png"), true);
    assert.equal(isLocalOrCustomUrl("http://127.0.0.1:5173/tiles/1/2/3.png"), true);
    assert.equal(isLocalOrCustomUrl("http://ipc.localhost/main"), true);
    assert.equal(isLocalOrCustomUrl("https://tiles.openfreemap.org/planet/5/12/13.pbf"), false);
    assert.equal(
      isLocalOrCustomUrl("https://s3.amazonaws.com/elevation-tiles-prod/1/0/0.png"),
      false,
    );
    assert.equal(isLocalOrCustomUrl(undefined), false);
  });

  it("classifies offline remote tile failures without swallowing HTTP errors, local errors, or style bugs", () => {
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "AJAXError: Failed to fetch (0)",
          source: "openmaptiles",
          status: 0,
          url: "https://tiles.openfreemap.org/planet/5/12/13.pbf",
        },
        true,
      ),
      true,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Failed to fetch",
          source: "openmaptiles",
          url: "https://tiles.openfreemap.org/planet/5/12/13.pbf",
        },
        false,
      ),
      false,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "HTTP 403 Forbidden",
          source: "layer-1",
          status: 403,
          url: "https://tiles.example.com/1/2/3.png",
        },
        true,
      ),
      false,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Failed to read local tile",
          source: "local-layer",
          url: "pmtiles://archive/1/2/3.mvt",
        },
        true,
      ),
      false,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Expected value to be of type number, but found string instead.",
        },
        true,
      ),
      false,
    );
    // Genuine local errors without a URL must not be swallowed while offline.
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Layer load failed: invalid GeoJSON",
        },
        true,
      ),
      false,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Tile decode error",
          tiles: { loaded: 0, failed: 3 },
          detail: '{"tile":{"z":5,"x":1,"y":2}}',
        },
        true,
      ),
      false,
    );
    // Remote tile parse/decode error with no status and non-network message must not be swallowed.
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Unimplemented type: 4",
          url: "https://tiles.openfreemap.org/planet/5/12/13.pbf",
          detail: '{"tile":{"z":5,"x":12,"y":13}}',
        },
        true,
      ),
      false,
    );
    // Remote vs local Cesium tile failures (no URL, layer-prefixed message, tiles tally).
    const layers = [
      {
        id: "remote-xyz",
        name: "Satellite",
        type: "raster",
        source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
      },
      {
        id: "local-mbtiles",
        name: "Local MBTiles",
        type: "raster",
        source: { type: "raster", tiles: ["geolibre-mbtiles://tile/{z}/{x}/{y}?path=foo"] },
      },
    ] as unknown as Parameters<typeof isOfflineNetworkMapEvent>[2];
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Satellite: Failed to obtain image tile X: 1 Y: 2 Level: 3",
          source: "cesium",
          layerId: "remote-xyz",
          tiles: { loaded: 4, failed: 1 },
        },
        true,
        layers,
      ),
      true,
    );
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "Local MBTiles: Failed to decode tile",
          source: "cesium",
          layerId: "local-mbtiles",
          tiles: { loaded: 0, failed: 1 },
        },
        true,
        layers,
      ),
      false,
    );
    // Anchored browser network rejections without a URL (e.g. sprite/glyph fetch) still match.
    assert.equal(
      isOfflineNetworkMapEvent(
        {
          message: "TypeError: Load failed",
        },
        true,
      ),
      true,
    );
  });

  it("notifies subscribers at most once when offline tiles become unavailable and clears on reconnect", () => {
    let notifications = 0;
    const stop = subscribeOfflineMapStatus(() => {
      notifications += 1;
    });
    try {
      setOnline(false);
      markOfflineMapUnavailable();
      markOfflineMapUnavailable();
      markOfflineMapUnavailable();
      assert.equal(notifications, 1);
      assert.deepEqual(getOfflineMapStatusSnapshot(), {
        offline: true,
        unavailable: true,
        dismissed: false,
      });

      dismissOfflineMapNotice();
      assert.equal(notifications, 2);
      assert.equal(getOfflineMapStatusSnapshot().dismissed, true);

      // Reconnecting clears both unavailable and dismissed state.
      dispatchWindowEvent("online");
      assert.equal(notifications, 3);
      assert.deepEqual(getOfflineMapStatusSnapshot(), {
        offline: false,
        unavailable: false,
        dismissed: false,
      });
    } finally {
      stop();
    }
  });

  it("coalesces offline diagnostic warnings to once per source until reconnect", () => {
    setOnline(false);
    assert.equal(claimOfflineSourceDiagnostic("openmaptiles"), true);
    assert.equal(claimOfflineSourceDiagnostic("openmaptiles"), false);
    assert.equal(claimOfflineSourceDiagnostic("geolibre-terrain-dem"), true);
    assert.equal(claimOfflineSourceDiagnostic("geolibre-terrain-dem"), false);

    dispatchWindowEvent("online");
    setOnline(false);
    assert.equal(claimOfflineSourceDiagnostic("openmaptiles"), true);
  });
});
