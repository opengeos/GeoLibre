import { act, fireEvent, render, screen, useAppStore, waitFor, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import type { AddLayerHandlers } from "../apps/geolibre-desktop/src/components/layout/toolbar/constants";

const { AddDataHubDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/AddDataHubDialog");
const { OPEN_ADD_DATA_EVENT, openAddDataHub } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/open-add-data");

/**
 * Render the hub with handlers that record which panel or form each click
 * opened.
 *
 * @returns The opened panels, in click order.
 */
function renderHub(): string[] {
  const opened: string[] = [];
  const addLayer = new Proxy({} as AddLayerHandlers, {
    get: (_target, name) => () => opened.push(`addLayer.${String(name)}`),
  });
  render(
    createElement(AddDataHubDialog, {
      addLayer,
      onSelectAddDataKind: (kind) => opened.push(`kind:${kind}`),
      onAddGltfModel: () => opened.push("gltf-model"),
      onOpenOsmPbfDialog: () => opened.push("osm-pbf"),
      onOpenTilePackageDialog: () => opened.push("vtpk"),
    }),
  );
  return opened;
}

/**
 * Switch to the ArcGIS engine in a flat view, which has the deck overlay. The
 * `helpers/dom` import resets the store after every test, so the switch lasts
 * for the current test only.
 */
function switchToArcgisFlatView(): void {
  const { preferences } = useAppStore.getState();
  useAppStore.setState({
    primaryRenderer: "arcgis",
    preferences: { ...preferences, map: { ...preferences.map, projection: "mercator" } },
  });
}

const openHub = (url: string) => act(() => openAddDataHub(url));
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const openButton = () => button(en.addDataHub.openDetected);

describe("AddDataHubDialog", () => {
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it("greys out Google and I3S tiles in the ArcGIS view, but not a tileset.json", () => {
    switchToArcgisFlatView();
    renderHub();
    for (const url of [
      "https://tiles.example.com/arcgis/rest/services/SF/SceneServer/layers/0",
      "https://tile.googleapis.com/v1/3dtiles/root.json?key=abc",
    ]) {
      openHub(url);
      assert.equal(openButton().disabled, true, url);
      assert.equal(openButton().title, en.plugin["3d-tiles"].arcgisSourceUnsupported, url);
    }
    openHub("https://data.example.com/city/tileset.json");
    assert.equal(openButton().disabled, false);
    assert.equal(openButton().title, "");
  });

  it("greys out an alternative the engine can't open", () => {
    switchToArcgisFlatView();
    renderHub();
    openHub("https://data.example.com/duck.glb");
    // The source list below the card has an entry of the same name.
    const alternatives = screen.getByText(en.addDataHub.orOpenAs).parentElement;
    assert.ok(alternatives);
    const splat = within(alternatives).getByRole<HTMLButtonElement>("button", {
      name: en.toolbar.item.splattingLayer,
    });
    assert.equal(splat.disabled, true);
    assert.equal(splat.title, en.renderer.layerArcgisUnsupported);
    // The model itself draws through the view's deck overlay.
    assert.equal(openButton().disabled, false);
  });

  it("says where to put a token it leaves out of an ArcGIS URL", () => {
    renderHub();
    const layer = "https://gis.example.gov/server/rest/services/Roads/FeatureServer/0";
    openHub(`${layer}?token=abc`);
    assert.ok(screen.getByText(layer));
    assert.ok(screen.getByText(en.addDataHub.notice.arcgisToken));
    openHub(`${layer}?f=pjson`);
    assert.equal(screen.queryByText(en.addDataHub.notice.arcgisToken), null);
  });

  it("hands the other choices the URL as pasted, token included", () => {
    const forms: unknown[] = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url } = (event as CustomEvent<{ kind: string; url?: string }>).detail;
      forms.push({ kind, url });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      renderHub();
      const pasted = "https://api.example.com/rest/services/orders?token=abc";
      openHub(pasted);
      fireEvent.click(openButton());
      openHub(pasted);
      // The source list below the card has an entry of the same name.
      const alternatives = screen.getByText(en.addDataHub.orOpenAs).parentElement;
      assert.ok(alternatives);
      fireEvent.click(within(alternatives).getByRole("button", { name: en.toolbar.layerType.wms }));
      assert.deepEqual(forms, [
        { kind: "arcgis", url: "https://api.example.com/rest/services/orders" },
        { kind: "wms", url: pasted },
      ]);
    } finally {
      window.removeEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    }
  });

  it("auto-detects a .nc URL as NetCDF, and offers WMS", () => {
    renderHub();
    openHub("https://data.example.com/sst.nc");
    // The panel reads a classic NetCDF-3 file by URL too, so a `.nc` file is no
    // longer only a suggestion.
    assert.ok(screen.getByText(en.addDataHub.confidence.high));
    assert.equal(screen.queryByText(en.addDataHub.confidence.medium), null);
    // A THREDDS server's WMS endpoint ends in the file's name too.
    const alternatives = screen.getByText(en.addDataHub.orOpenAs).parentElement;
    assert.ok(alternatives);
    const wms = within(alternatives).getByRole("button", { name: en.toolbar.layerType.wms });
    assert.equal((wms as HTMLButtonElement).disabled, false);
  });

  it("hides a URL's credentials in the copy toast and says they were copied, and warns when a manual copy shows them", async () => {
    let writeText = async () => {};
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => writeText() },
    });
    renderHub();
    const toasts: { message: string; description?: string }[] = [];
    const copy = async (url: string) => {
      clearNotifications();
      openHub(url);
      fireEvent.click(openButton());
      await waitFor(() => assert.equal(useNotificationStore.getState().notifications.length, 1));
      const [{ message, description }] = useNotificationStore.getState().notifications;
      toasts.push({ message, description });
    };
    const plain = "https://data.example.com/autzen.copc.laz";
    const google = "https://tile.googleapis.com/v1/3dtiles/root.json?key=abc";
    await copy(plain);
    await copy(google);
    writeText = async () => {
      throw new Error("Clipboard write denied");
    };
    await copy(plain);
    await copy(google);
    assert.deepEqual(toasts, [
      { message: en.addDataHub.urlCopiedForPanel, description: plain },
      {
        message: en.addDataHub.urlCopiedWithCredentialsForPanel,
        description: "https://tile.googleapis.com/v1/3dtiles/root.json",
      },
      { message: en.addDataHub.urlManualCopyForPanel, description: plain },
      { message: en.addDataHub.urlManualCopyWithCredentialsForPanel, description: google },
    ]);
  });

  it("copies the URL for a panel or form that opens empty, and hands it to a form that takes one", () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    const forms: unknown[] = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url } = (event as CustomEvent<{ kind: string; url?: string }>).detail;
      forms.push({ kind, url });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      const opened = renderHub();
      const copc = "https://data.example.com/autzen.copc.laz";
      openHub(copc);
      fireEvent.click(openButton());
      assert.deepEqual(opened, ["addLayer.lidar"]);
      assert.deepEqual(copied, [copc]);

      const pmtiles = "https://data.example.com/buildings.pmtiles";
      openHub(pmtiles);
      fireEvent.click(openButton());
      assert.deepEqual(forms, [{ kind: "pmtiles", url: pmtiles }]);
      assert.deepEqual(copied, [copc]);

      // An Add Data form that opens empty, and a dialog the hub opens itself.
      const cityjson = "https://data.example.com/rotterdam.city.json";
      openHub(cityjson);
      fireEvent.click(openButton());
      const model = "https://data.example.com/duck.glb";
      openHub(model);
      fireEvent.click(openButton());
      assert.deepEqual(opened, ["addLayer.lidar", "kind:cityjson", "gltf-model"]);
      assert.deepEqual(copied, [copc, cityjson, model]);
      assert.deepEqual(forms, [{ kind: "pmtiles", url: pmtiles }]);
    } finally {
      window.removeEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    }
  });
});
