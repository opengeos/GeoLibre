import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  attachEngineListeners,
  buildViewChangePayload,
} from "../apps/geolibre-desktop/src/hooks/commandBridgeEvents";
import type { MapViewState } from "../packages/core/src/types";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("useCommandBridge view-change emission", () => {
  it("wires attachEngineListeners inside useCommandBridge", () => {
    const hookSource = readFileSync(
      join(root, "apps/geolibre-desktop/src/hooks/useCommandBridge.ts"),
      "utf8",
    );
    assert.ok(hookSource.includes("attachEngineListeners(engine, emit)"));
  });
  it("builds view-change payloads with center, zoom, bearing, pitch, and bounds", () => {
    const view: MapViewState = {
      center: [-83.92, 35.96],
      zoom: 12.5,
      bearing: 15,
      pitch: 30,
      bbox: [-84.1, 35.8, -83.7, 36.1],
    };
    const payload = buildViewChangePayload({
      readView: () => view,
      getViewBounds: () => [-84.2, 35.7, -83.6, 36.2],
    });
    assert.deepEqual(payload, {
      center: [-83.92, 35.96],
      zoom: 12.5,
      bearing: 15,
      pitch: 30,
      bounds: [-84.1, 35.8, -83.7, 36.1],
    });
  });

  it("falls back to getViewBounds when readView omits bbox", () => {
    const payload = buildViewChangePayload({
      readView: () => ({ center: [0, 0], zoom: 3, bearing: 0, pitch: 0 }),
      getViewBounds: () => [-10, -5, 10, 5],
    });
    assert.deepEqual(payload.bounds, [-10, -5, 10, 5]);
  });

  it("emits view-change on camera idle and cleans up subscriptions", () => {
    let idleListener: (() => void) | null = null;
    let clickListener: ((lngLat: [number, number]) => void) | null = null;
    let idleUnsubscribed = false;
    let clickUnsubscribed = false;
    const emitted: Array<{ event: string; payload: unknown }> = [];

    const detach = attachEngineListeners(
      {
        identifyFeatures: () => [],
        onMapClick: (fn) => {
          clickListener = fn;
          return () => {
            clickUnsubscribed = true;
          };
        },
        onCameraIdle: (fn) => {
          idleListener = () => fn();
          return () => {
            idleUnsubscribed = true;
          };
        },
        readView: () => ({
          center: [-122.42, 37.78],
          zoom: 11,
          bearing: 0,
          pitch: 45,
          bbox: [-122.5, 37.7, -122.3, 37.85],
        }),
        getViewBounds: () => [-122.5, 37.7, -122.3, 37.85],
      },
      (event, payload) => emitted.push({ event, payload }),
    );

    assert.ok(idleListener);
    assert.ok(clickListener);
    (idleListener as () => void)();
    // Identical consecutive camera-idle view is deduplicated and not re-emitted.
    (idleListener as () => void)();
    (clickListener as (lngLat: [number, number]) => void)([-122.42, 37.78]);

    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].event, "view-change");
    assert.deepEqual(emitted[0].payload, {
      center: [-122.42, 37.78],
      zoom: 11,
      bearing: 0,
      pitch: 45,
      bounds: [-122.5, 37.7, -122.3, 37.85],
    });
    assert.equal(emitted[1].event, "click");

    detach();
    assert.equal(idleUnsubscribed, true);
    assert.equal(clickUnsubscribed, true);
  });
});

describe("DashMap front end (geolibre.js)", () => {
  it("wires view-change to viewData and encodes chrome query flags", () => {
    const jsPath = join(root, "python/src/geolibre/static/dash/geolibre.js");
    const source = readFileSync(jsPath, "utf8");

    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const effects: Array<() => void> = [];
    const posted: Array<{ msg: unknown; origin: string }> = [];
    const propsUpdates: Array<Record<string, unknown>> = [];
    const fakeContentWindow = {
      postMessage: (msg: unknown, origin: string) => posted.push({ msg, origin }),
    };

    const reactStub = {
      useRef: (initial: unknown) => ({ current: initial }),
      useCallback: (fn: unknown) => fn,
      useEffect: (fn: () => void) => {
        effects.push(fn);
      },
      createElement: (_tag: string, props: Record<string, unknown>) => {
        if (props.ref && typeof props.ref === "object") {
          (props.ref as { current: unknown }).current = { contentWindow: fakeContentWindow };
        }
        return { tag: _tag, props };
      },
    };

    const sandbox: Record<string, unknown> = {
      URL,
      window: {
        React: reactStub,
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          (listeners[type] ??= []).push(fn);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          listeners[type] = (listeners[type] ?? []).filter((f) => f !== fn);
        },
      },
    };
    vm.runInNewContext(source, sandbox);

    const DashMap = (
      sandbox.window as {
        geolibre: { DashMap: (p: Record<string, unknown>) => { props: Record<string, unknown> } };
      }
    ).geolibre.DashMap;
    const authoritativeProject = {
      version: 1,
      name: "Demo",
      basemapStyleUrl: "https://tiles.example.com/style.json?key=SECRET&v=2&constructor=1",
      basemapVisible: true,
      basemapOpacity: 1,
      preferences: { geocoding: { apiKeys: { nominatim: "geo-secret" } } },
      styles: {
        l1: { fillColor: "#ff0000" },
        l2: { fillColor: "#00ff00" },
      },
      layers: [
        {
          id: "l1",
          name: "Roads",
          visible: true,
          style: { fillColor: "#ff0000" },
          source: { type: "vector", url: "https://api.example.com/tiles.json?token=TOPSECRET" },
        },
        {
          id: "l2",
          name: "Parcels",
          visible: true,
          style: { fillColor: "#00ff00" },
          source: { type: "geojson", url: "https://api.example.com/parcels.geojson" },
          metadata: {
            sourceKind: "maplibre-gl-vector",
            originalUrl: "https://api.example.com/parcels.geojson",
            localFileReloadable: true,
          },
          geojson: { type: "FeatureCollection", features: [] },
        },
      ],
    };
    const renderProps = {
      appUrl: "http://127.0.0.1:8765/",
      theme: "dark",
      layout: "embed",
      toolbar: false,
      layer_panel: true,
      style_panel: false,
      status_bar: false,
      className: "custom-map",
      project: authoritativeProject,
      setProps: (update: Record<string, unknown>) => propsUpdates.push(update),
    };
    const el = DashMap(renderProps);

    assert.equal(
      el.props.src,
      "http://127.0.0.1:8765/index.html?embed=1&theme=dark&layout=embed&toolbar=hidden&layerPanel=visible&stylePanel=hidden&statusBar=hidden",
    );
    assert.equal(el.props.className, "custom-map");

    // Run effects to attach the message listener
    for (const runEffect of effects) runEffect();

    // Simulate geolibre:ready followed by geolibre:event view-change
    const onMessage = listeners.message?.[0];
    assert.ok(onMessage);
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:ready" },
    });
    assert.equal(posted.length, 1);
    assert.equal((posted[0].msg as { seq: number }).seq, 1);

    const viewPayload = {
      center: [-83.92, 35.96],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      bounds: [-84, 35.9, -83.8, 36.0],
    };
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:event", event: "view-change", payload: viewPayload },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(propsUpdates)), [{ viewData: viewPayload }]);

    // Live redacted state (seq: 1) preserves camera, basemap display settings, restyles,
    // and committed GeoJSON/source-backed edits while retaining authoritative credentials
    // and unchanged top-level styles.
    const editedFc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [1, 2] },
          properties: { ok: 1 },
        },
      ],
    };
    const redactedLiveProject = {
      version: 1,
      name: "Demo",
      basemapStyleUrl: "https://tiles.example.com/style.json?v=2&constructor=1",
      basemapVisible: false,
      basemapOpacity: 0.4,
      preferences: { geocoding: { apiKeys: {} } },
      mapView: { zoom: 10, center: [-83.92, 35.96] },
      layers: [
        {
          id: "l1",
          name: "Roads",
          visible: false,
          style: { fillColor: "#0000ff" },
          source: { type: "vector", url: "https://api.example.com/tiles.json" },
        },
        {
          id: "l2",
          name: "Parcels",
          visible: true,
          style: { fillColor: "#00ff00" },
          source: { type: "geojson" },
          metadata: { sourceKind: "maplibre-gl-vector", embeddedGeoJSON: editedFc },
          geojson: editedFc,
        },
      ],
    };
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:state", seq: 1, project: redactedLiveProject },
    });
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:ready" },
    });
    assert.equal(posted.length, 2);
    const reloaded = JSON.parse(
      JSON.stringify((posted[1].msg as { project: Record<string, unknown> }).project),
    );
    assert.equal(
      reloaded.basemapStyleUrl,
      "https://tiles.example.com/style.json?key=SECRET&v=2&constructor=1",
    );
    assert.equal(reloaded.basemapVisible, false);
    assert.equal(reloaded.basemapOpacity, 0.4);
    assert.deepEqual(reloaded.preferences, { geocoding: { apiKeys: { nominatim: "geo-secret" } } });
    assert.deepEqual(reloaded.mapView, { zoom: 10, center: [-83.92, 35.96] });
    assert.equal(reloaded.layers[0].visible, false);
    assert.deepEqual(reloaded.layers[0].style, { fillColor: "#0000ff" });
    assert.equal(
      reloaded.layers[0].source.url,
      "https://api.example.com/tiles.json?token=TOPSECRET",
    );
    // Restyled l1 clears stale top-level styles.l1 while unchanged l2 retains styles.l2.
    assert.equal("l1" in reloaded.styles, false);
    assert.deepEqual(reloaded.styles.l2, { fillColor: "#00ff00" });
    // Source-backed committed edit preserves edited GeoJSON and drops source.url.
    assert.deepEqual(reloaded.layers[1].geojson, editedFc);
    assert.equal("url" in reloaded.layers[1].source, false);
    assert.equal("originalUrl" in reloaded.layers[1].metadata, false);

    // Reject stale geolibre:state from an earlier load sequence (seq: 1 < current seq: 2).
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: {
        type: "geolibre:state",
        seq: 1,
        project: { version: 1, name: "Stale", mapView: { zoom: 2 }, layers: [] },
      },
    });
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:ready" },
    });
    assert.equal(posted.length, 3);
    const afterStale = JSON.parse(
      JSON.stringify((posted[2].msg as { project: Record<string, unknown> }).project),
    );
    assert.deepEqual(afterStale.mapView, { zoom: 10, center: [-83.92, 35.96] });

    // Intentionally removing a non-credential query parameter (v=2) is NOT treated as redaction.
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: {
        type: "geolibre:state",
        seq: 3,
        project: {
          version: 1,
          name: "Demo",
          basemapStyleUrl: "https://tiles.example.com/style.json",
          layers: [],
        },
      },
    });
    onMessage({
      source: fakeContentWindow,
      origin: "http://127.0.0.1:8765",
      data: { type: "geolibre:ready" },
    });
    assert.equal(posted.length, 4);
    const afterBasemapChange = JSON.parse(
      JSON.stringify((posted[3].msg as { project: Record<string, unknown> }).project),
    );
    assert.equal(afterBasemapChange.basemapStyleUrl, "https://tiles.example.com/style.json");
  });
});
