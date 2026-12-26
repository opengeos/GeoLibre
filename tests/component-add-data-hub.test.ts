import { act, fireEvent, render, screen, useAppStore, waitFor, within } from "./helpers/dom";
import type { MapEngine } from "@geolibre/map";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement, createRef } from "react";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import type { OpenAddDataDetail } from "../apps/geolibre-desktop/src/components/layout/add-data/open-add-data";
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

  it("says where a token it takes out of an ArcGIS URL goes", () => {
    renderHub();
    const layer = "https://gis.example.gov/server/rest/services/Roads/FeatureServer/0";
    openHub(`${layer}?token=abc`);
    assert.ok(screen.getByText(layer));
    assert.ok(screen.getByText(en.addDataHub.notice.arcgisToken));
    openHub(`${layer}?f=pjson`);
    assert.equal(screen.queryByText(en.addDataHub.notice.arcgisToken), null);
  });

  it("hands the ArcGIS form the service or layer root and the token it took out of the URL", () => {
    const forms: unknown[] = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url, token } = (event as CustomEvent<OpenAddDataDetail>).detail;
      forms.push({ kind, url, token });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      renderHub();
      const base = "https://gis.example.gov/server/rest/services";
      openHub(`${base}/Roads/FeatureServer/0?token=abc`);
      fireEvent.click(openButton());
      openHub(`${base}/Parcels/MapServer/export?bbox=0,0,1,1&token=abc`);
      fireEvent.click(openButton());
      // Enter opens the detected source too.
      openHub(`${base}/Parcels/MapServer/export?bbox=0,0,1,1&token=abc`);
      fireEvent.keyDown(
        screen.getByRole("textbox", { name: en.addDataHub.searchOrPastePlaceholder }),
        { key: "Enter" },
      );
      openHub(`${base}/Parcels/MapServer?f=pjson`);
      fireEvent.click(openButton());
      assert.deepEqual(forms, [
        { kind: "arcgis", url: `${base}/Roads/FeatureServer/0`, token: "abc" },
        { kind: "arcgis", url: `${base}/Parcels/MapServer`, token: "abc" },
        { kind: "arcgis", url: `${base}/Parcels/MapServer`, token: "abc" },
        { kind: "arcgis", url: `${base}/Parcels/MapServer`, token: undefined },
      ]);
    } finally {
      window.removeEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    }
  });

  it("opens the Add ArcGIS layer dialog with that token filled in under Authentication, and clears it when reopened from the menu", async () => {
    const { AddDataDialog } =
      await import("../apps/geolibre-desktop/src/components/layout/AddDataDialog");
    const { useAddDataDialogState } =
      await import("../apps/geolibre-desktop/src/hooks/toolbar/useAddDataDialogState");
    // The dialog as the toolbar mounts it, and the hook call the Add Data menu
    // makes to open it (the menu's own wiring is not exercised here).
    let openFromMenu: ReturnType<typeof useAddDataDialogState>["openAddDataKind"] = () => {};
    function ToolbarAddDataDialog() {
      const { openAddDataKind, dialogProps } = useAddDataDialogState(false);
      openFromMenu = openAddDataKind;
      return createElement(AddDataDialog, {
        ...dialogProps,
        mapControllerRef: createRef<MapEngine>(),
      });
    }
    render(createElement(ToolbarAddDataDialog));
    renderHub();
    const base = "https://gis.example.gov/server/rest/services";
    /** Read the open ArcGIS form, then close it. */
    const readArcgisForm = () => {
      const dialog = screen.getByRole("dialog", { name: en.addData.kind.arcgis.label });
      const field = (label: string) =>
        within(dialog).queryByLabelText<HTMLInputElement | HTMLSelectElement>(label)?.value;
      const form = {
        url: field(en.addData.common.serviceUrl),
        layerType: field(en.addData.common.layerType),
        authentication: field(en.addData.arcgis.authentication),
        token: field(en.addData.arcgis.accessToken),
      };
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      return form;
    };
    /** Paste `url` into the hub, open the detected source, and read the form. */
    const openArcgisForm = (url: string) => {
      openHub(url);
      fireEvent.click(openButton());
      return readArcgisForm();
    };
    assert.deepEqual(openArcgisForm(`${base}/Roads/FeatureServer/0?token=abc`), {
      url: `${base}/Roads/FeatureServer/0`,
      layerType: "feature",
      authentication: "token",
      token: "abc",
    });
    assert.deepEqual(openArcgisForm(`${base}/Parcels/MapServer/export?bbox=0,0,1,1&token=abc`), {
      url: `${base}/Parcels/MapServer`,
      layerType: "map-service",
      authentication: "token",
      token: "abc",
    });
    // The URL and token don't outlast the dialog they were handed to.
    act(() => openFromMenu("arcgis"));
    assert.deepEqual(readArcgisForm(), {
      url: "",
      layerType: "feature",
      authentication: "none",
      token: undefined,
    });
    assert.deepEqual(openArcgisForm(`${base}/Parcels/MapServer?f=pjson`), {
      url: `${base}/Parcels/MapServer`,
      layerType: "map-service",
      authentication: "none",
      token: undefined,
    });
  });

  it("opens the delimited text form on a pasted Google Sheets link", () => {
    const forms: unknown[] = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url } = (event as CustomEvent<OpenAddDataDetail>).detail;
      forms.push({ kind, url });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      renderHub();
      const pasted = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?gid=42#gid=42";
      openHub(pasted);
      assert.ok(screen.getByText(en.addDataHub.reason.googleSheets));
      // The link people know, not the CSV address behind it.
      assert.ok(screen.getByText(pasted));
      fireEvent.click(openButton());
      // So does a plain CSV link, which the form used to open without.
      const csv = "https://data.example.com/stations.csv";
      openHub(csv);
      fireEvent.click(openButton());
      assert.deepEqual(forms, [
        { kind: "delimited-text", url: pasted },
        { kind: "delimited-text", url: csv },
      ]);
    } finally {
      window.removeEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    }
  });

  it("hands the other choices the URL as pasted, token included", () => {
    const forms: unknown[] = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url, token } = (event as CustomEvent<OpenAddDataDetail>).detail;
      forms.push({ kind, url, token });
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
      // The WMS form keeps the token in its URL, so the event carries none.
      assert.deepEqual(forms, [
        { kind: "arcgis", url: "https://api.example.com/rest/services/orders", token: "abc" },
        { kind: "wms", url: pasted, token: undefined },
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
