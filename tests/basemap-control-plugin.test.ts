import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { DEFAULT_BASEMAPS } from "maplibre-gl-basemap-control";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, useAppStore } from "@geolibre/core";
import {
  BASEMAP_CONTROL_PLUGIN_ID,
  PANEL_CREDENTIAL_FIELDS,
  getActiveBasemapControl,
  maplibreBasemapControlPlugin as plugin,
  withoutMainlandChinaBasemaps,
} from "../packages/plugins/src/plugins/maplibre-basemap-control";
import { isPluginEngineSupported } from "../packages/plugins/src/types";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";

// The docked panel mounts the control's real DOM, so give the plugin a
// minimal document for the duration of this file.
const dom = parseHTML("<html><body></body></html>");
const globals = globalThis as unknown as Record<string, unknown>;
for (const key of ["document", "window", "HTMLElement", "Event"]) {
  if (globals[key] === undefined) {
    globals[key] =
      key === "window"
        ? dom.window
        : ((dom as unknown as Record<string, unknown>)[key] ??
          (dom.window as unknown as Record<string, unknown>)[key]);
  }
}
// linkedom has no <select> value setter; the panel's filters use one.
const selectProto = (dom.window as unknown as { HTMLSelectElement: { prototype: object } })
  .HTMLSelectElement.prototype;
Object.defineProperty(selectProto, "value", {
  configurable: true,
  get(this: Element) {
    return this.getAttribute("data-test-value") ?? "";
  },
  set(this: Element, value: unknown) {
    this.setAttribute("data-test-value", String(value));
  },
});
globals.requestAnimationFrame ??= (callback: () => void) => setTimeout(callback, 0);
globals.MutationObserver ??= class {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
};
globals.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
  unobserve() {}
};

/** A raster basemap layer as the control leaves it in the store when stacked. */
function stackedRasterBasemap(basemapId: string): GeoLibreLayer {
  return {
    id: `basemap-${basemapId}`,
    name: basemapId,
    type: "raster",
    source: { type: "raster", tiles: [`https://example.com/${basemapId}.png`] },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: { sourceKind: "maplibre-basemap-control", basemapId },
  };
}

/**
 * A fake app that records every unregisterExternalNativeLayer call and mirrors
 * the real one (which removes the store layer), so a test can assert whether
 * deactivate wiped the stacked basemaps or left them alone.
 */
function fakeApp(unregistered: string[]): GeoLibreAppAPI {
  const container = dom.document.createElement("div");
  const map = {
    getContainer: () => container,
    on: () => {},
    off: () => {},
    once: () => {},
  };
  const panels = new Map<string, GeoLibreRightPanelRegistration>();
  const cleanups = new Map<string, () => void>();
  return {
    getMap: () => map,
    registerRightPanel: (registration: GeoLibreRightPanelRegistration) => {
      panels.set(registration.id, registration);
      return () => panels.delete(registration.id);
    },
    openRightPanel: (id: string) => {
      const cleanup = panels.get(id)?.render(dom.document.createElement("div"));
      if (typeof cleanup === "function") cleanups.set(id, cleanup);
      return panels.has(id);
    },
    closeRightPanel: (id: string) => {
      cleanups.get(id)?.();
      cleanups.delete(id);
    },
    getActiveBasemap: () => "https://tiles.openfreemap.org/styles/liberty",
    unregisterExternalNativeLayer: (id: string) => {
      unregistered.push(id);
      useAppStore.getState().removeLayer(id);
    },
  } as unknown as GeoLibreAppAPI;
}

describe("maplibreBasemapControlPlugin lifecycle", () => {
  beforeEach(() => {
    useAppStore.setState({ layers: [] });
  });

  afterEach(() => {
    // Tear the control down so module-level state never leaks between tests.
    if (getActiveBasemapControl()) plugin.deactivate?.(fakeApp([]));
    useAppStore.setState({ layers: [] });
  });

  it("has the exported id", () => {
    assert.equal(plugin.id, BASEMAP_CONTROL_PLUGIN_ID);
  });

  it("keeps stacked raster basemaps in the store when deactivated", () => {
    useAppStore.getState().addLayer(stackedRasterBasemap("google-satellite"));
    const unregistered: string[] = [];
    const app = fakeApp(unregistered);

    plugin.activate(app);
    plugin.deactivate?.(app);

    // The layer survives and nothing was unregistered/removed.
    assert.deepEqual(unregistered, []);
    assert.equal(
      useAppStore
        .getState()
        .layers.filter((l) => l.metadata?.sourceKind === "maplibre-basemap-control").length,
      1,
    );
  });

  it("relinks and highlights restored rasters on reactivation", () => {
    useAppStore.getState().addLayer(stackedRasterBasemap("google-satellite"));
    const app = fakeApp([]);

    plugin.activate(app);
    plugin.deactivate?.(app);
    plugin.activate(app);

    const control = getActiveBasemapControl();
    assert.ok(control, "control should be active after reactivation");
    const state = control.getState();
    // The reopened panel highlights the restored raster (not just the style
    // basemap) and is back in overlay/stack mode.
    assert.ok(state.activeBasemapIds.includes("google-satellite"));
    assert.equal(state.allowMultiple, true);
  });

  it("leaves the mainland-China providers out of the live catalog only under block", () => {
    const providers = () =>
      new Set(
        getActiveBasemapControl()!
          .getBasemaps()
          .map((basemap) => basemap.provider),
      );
    const app = fakeApp([]);
    try {
      plugin.activate(app);
      assert.ok(providers().has("amap"));
      plugin.deactivate?.(app);

      useAppStore.getState().setRegionalBasemapPolicy("block");
      plugin.activate(app);
      const blocked = providers();
      for (const id of ["amap", "tencent", "tianditu"]) assert.equal(blocked.has(id), false, id);
      assert.ok(blocked.size > 0, "the rest of the catalog is still offered");
    } finally {
      useAppStore.getState().setRegionalBasemapPolicy("allow");
    }
  });
});

describe("Mapbox basemap control", () => {
  it("supports Mapbox and restores its native style selection", () => {
    assert.equal(isPluginEngineSupported(plugin, "mapbox"), true);
    const app = fakeApp([]);
    const mapboxMap = app.getMap!() as unknown as NonNullable<
      ReturnType<NonNullable<GeoLibreAppAPI["getMapboxMap"]>>
    >;
    app.getMapboxMap = () => mapboxMap;
    app.getActiveBasemap = () => "mapbox://styles/mapbox/satellite-v9";
    try {
      plugin.activate(app);
      const control = getActiveBasemapControl()!;
      assert.equal(control.getState().activeBasemapId, "mapbox-satellite");
      assert.ok(control.getBasemaps().some((b) => b.id === "mapbox-standard"));
      assert.ok(control.getBasemaps().some((b) => b.id === "openfreemap-liberty"));
    } finally {
      plugin.deactivate?.(app);
    }
  });
});

describe("Basemap control API keys", () => {
  /** A fake app with an in-memory `app.credentials`, plus the panel it renders into. */
  function appWithCredentials(saved: Map<string, string>) {
    const app = fakeApp([]);
    let panel: HTMLElement | null = null;
    const registerRightPanel = app.registerRightPanel!;
    app.registerRightPanel = (registration) =>
      registerRightPanel({
        ...registration,
        render: (container) => {
          panel = container;
          return registration.render(container);
        },
      });
    app.credentials = {
      get: (name) => saved.get(name) ?? "",
      set: (name, value) => {
        if (value) saved.set(name, value);
        else saved.delete(name);
        return true;
      },
      location: () => "browser",
    };
    return { app, getPanel: () => panel! };
  }

  /** Types `value` into the control's credential input wrapped by `className`. */
  function typeInto(panel: HTMLElement, className: string, value: string): void {
    const input = panel.querySelector<HTMLInputElement>(`.${className} input`);
    assert.ok(input, `no input under .${className}`);
    input.value = value;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  }

  afterEach(() => {
    if (getActiveBasemapControl()) plugin.deactivate?.(fakeApp([]));
  });

  it("maps every upstream credential field", () => {
    const saved = new Map<string, string>();
    const { app, getPanel } = appWithCredentials(saved);
    plugin.activate(app);
    // Open the API keys view so every provider's field is rendered.
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    const upstream = [...getPanel().querySelectorAll(".basemap-control-input")]
      .map((input) => input.parentElement?.className ?? "")
      .filter((className) => /^basemap-control-[a-z-]+-(key|token|region)$/.test(className));
    // A failed match (renamed wrappers, view not opened) fails here, not silently.
    const mapped: string[] = PANEL_CREDENTIAL_FIELDS.map((field) => field.className);
    assert.equal(upstream.length, mapped.length, `found ${upstream.join(", ")}`);
    for (const className of upstream) assert.ok(mapped.includes(className), className);
  });

  it("saves a key typed in the panel and seeds it on reactivation", () => {
    const saved = new Map<string, string>();
    const { app, getPanel } = appWithCredentials(saved);
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    typeInto(getPanel(), "basemap-control-maptiler-key", " my-maptiler-key ");
    assert.equal(saved.get("maptiler"), "my-maptiler-key");

    plugin.deactivate?.(app);
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    const input = getPanel().querySelector<HTMLInputElement>(".basemap-control-maptiler-key input");
    assert.equal(input?.value, "my-maptiler-key");

    // Clearing the field deletes the saved key.
    typeInto(getPanel(), "basemap-control-maptiler-key", "");
    assert.equal(saved.has("maptiler"), false);
  });

  it("explains where saved basemap API keys live in the API keys view", () => {
    const saved = new Map<string, string>();
    const { app, getPanel } = appWithCredentials(saved);
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    assert.match(
      getPanel().querySelector(".basemap-control-settings-storage-note")?.textContent ?? "",
      /saved in this browser's local storage, never in project files/i,
    );

    plugin.deactivate?.(app);
    app.credentials = { ...app.credentials!, location: () => "keychain" };
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    assert.match(
      getPanel().querySelector(".basemap-control-settings-storage-note")?.textContent ?? "",
      /saved in your system keychain, never in project files/i,
    );

    plugin.deactivate?.(app);
    app.credentials = {
      ...app.credentials!,
      location: () => "session",
      set: (name, value) => {
        if (value) saved.set(name, value);
        else saved.delete(name);
        return false;
      },
    };
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    typeInto(getPanel(), "basemap-control-protomaps-key", "pm-session");
    assert.match(
      getPanel().querySelector(".basemap-control-settings-storage-note")?.textContent ?? "",
      /kept in memory for this page session only.*re-entered next session/i,
    );
  });

  it("switches the storage note to session-only when credential persistence fails", () => {
    const saved = new Map<string, string>();
    const { app, getPanel } = appWithCredentials(saved);
    app.credentials = {
      ...app.credentials!,
      set: () => false,
    };
    plugin.activate(app);
    getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
    typeInto(getPanel(), "basemap-control-protomaps-key", "pm-temp");
    assert.match(
      getPanel().querySelector(".basemap-control-settings-storage-note")?.textContent ?? "",
      /last only until this session closes/i,
    );
  });

  it("keeps the API keys input element intact when typing triggers a runtime-env refresh", () => {
    const saved = new Map<string, string>();
    const { app, getPanel } = appWithCredentials(saved);
    const prevEnv = (dom.window as unknown as { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> })
      .__GEOLIBRE_RUNTIME_ENV__;
    const origSet = app.credentials!.set;
    app.credentials = {
      ...app.credentials!,
      set: (name, value) => {
        const ok = origSet(name, value);
        if (name === "protomaps") {
          (
            dom.window as unknown as { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> }
          ).__GEOLIBRE_RUNTIME_ENV__ = { VITE_PROTOMAPS_API_KEY: value };
          dom.window.dispatchEvent(new dom.window.Event("geolibre:runtime-env-change"));
        }
        return ok;
      },
    };
    try {
      plugin.activate(app);
      getPanel().querySelector<HTMLElement>("[aria-label='API keys']")?.click();
      const beforeInput = getPanel().querySelector<HTMLInputElement>(
        ".basemap-control-protomaps-key input",
      );
      assert.ok(beforeInput);
      typeInto(getPanel(), "basemap-control-protomaps-key", "pm-1");
      const afterInput = getPanel().querySelector<HTMLInputElement>(
        ".basemap-control-protomaps-key input",
      );
      assert.equal(afterInput, beforeInput);
    } finally {
      (
        dom.window as unknown as { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> }
      ).__GEOLIBRE_RUNTIME_ENV__ = prevEnv;
    }
  });
});

describe("Basemaps control with regional basemaps disabled", () => {
  // Matches by id and tile host as well as `provider`, so the test fails if the
  // upstream catalog renames a provider id and the filter silently goes stale.
  const servedFromMainlandChina = (basemap: (typeof DEFAULT_BASEMAPS)[number]) =>
    /^(amap|tencent|tianditu)-/.test(basemap.id) ||
    /autonavi\.com|gtimg\.com|tianditu\.gov\.cn/.test(JSON.stringify(basemap.source));

  it("drops every mainland-China entry of the real catalog and keeps the rest", () => {
    const china = DEFAULT_BASEMAPS.filter(servedFromMainlandChina);
    assert.ok(china.length >= 3, "the catalog still ships Amap, Tencent and Tianditu");
    const kept = withoutMainlandChinaBasemaps(DEFAULT_BASEMAPS);
    assert.deepEqual(kept.filter(servedFromMainlandChina), []);
    assert.equal(kept.length, DEFAULT_BASEMAPS.length - china.length);
  });
});
