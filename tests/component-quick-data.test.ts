import { act, fireEvent, render, screen, waitFor, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import {
  QUICK_DATA_STORAGE_KEY,
  readQuickDataEntries,
} from "../apps/geolibre-desktop/src/lib/quick-data-sources";
import type { OpenAddDataDetail } from "../apps/geolibre-desktop/src/components/layout/add-data/open-add-data";
import type { AddLayerHandlers } from "../apps/geolibre-desktop/src/components/layout/toolbar/constants";

const { AddDataHubDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/AddDataHubDialog");
const { OPEN_ADD_DATA_EVENT, openAddDataHub } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/open-add-data");

interface RenderOptions {
  desktopRuntime?: boolean;
  onAddFilePath?: (path: string, options?: { layerName?: string }) => Promise<string | null>;
  onPickLocalFile?: () => Promise<string | null>;
}

function renderHub(options: RenderOptions = {}) {
  const opened: string[] = [];
  const addLayer = new Proxy({} as AddLayerHandlers, {
    get: (_target, name) => () => opened.push(`addLayer.${String(name)}`),
  });
  const result = render(
    createElement(AddDataHubDialog, {
      addLayer,
      onSelectAddDataKind: (kind) => opened.push(`kind:${kind}`),
      onAddGltfModel: () => opened.push("gltf-model"),
      onOpenOsmPbfDialog: () => opened.push("osm-pbf"),
      onOpenTilePackageDialog: () => opened.push("vtpk"),
      desktopRuntime: options.desktopRuntime ?? true,
      onAddFilePath: options.onAddFilePath,
      onPickLocalFile: options.onPickLocalFile,
    }),
  );
  return { ...result, opened };
}

const openHub = (initialQuery?: string) => act(() => openAddDataHub(initialQuery));

describe("AddDataHubDialog Quick Data local file paths", () => {
  afterEach(() => {
    window.localStorage.removeItem(QUICK_DATA_STORAGE_KEY);
  });

  it("registers a local file path manually with a custom name, persists across remounts, and opens it on desktop", async () => {
    const calls: Array<{ path: string; layerName?: string }> = [];
    const onAddFilePath = async (path: string, options?: { layerName?: string }) => {
      calls.push({ path, layerName: options?.layerName });
      return null;
    };

    const first = renderHub({ desktopRuntime: true, onAddFilePath });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/county_parcels.geojson" },
    });
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
      target: { value: "County Parcels" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

    assert.ok(screen.getByText("County Parcels"));
    assert.ok(screen.getByText("/data/county_parcels.geojson"));
    assert.equal(readQuickDataEntries().length, 1);

    // Unmount and remount to simulate app restart / switching projects.
    first.unmount();
    renderHub({ desktopRuntime: true, onAddFilePath });
    openHub();

    const quickSection = screen.getByTestId("quick-data-section");
    assert.ok(within(quickSection).getByText("County Parcels"));
    fireEvent.click(within(quickSection).getByText("County Parcels"));

    await waitFor(() => {
      assert.deepEqual(calls, [
        { path: "/data/county_parcels.geojson", layerName: "County Parcels" },
      ]);
    });
  });

  it("picks a local file via the file browser, derives a default name, and supports editing and removing", async () => {
    let nextPicked: string | null = "C:\\GIS\\state_roads.gpkg";
    renderHub({
      desktopRuntime: true,
      onPickLocalFile: async () => nextPicked,
    });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.browseButton }));

    await waitFor(() => {
      const locationInput = screen.getByLabelText<HTMLInputElement>(
        en.addDataHub.quickData.locationLabel,
      );
      assert.equal(locationInput.value, "C:\\GIS\\state_roads.gpkg");
    });
    const nameInput = screen.getByLabelText<HTMLInputElement>(en.addDataHub.quickData.nameLabel);
    assert.equal(nameInput.value, "state_roads");

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText("state_roads"));

    // Edit entry name and path.
    fireEvent.click(screen.getByRole("button", { name: "Edit state_roads" }));
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
      target: { value: "State Highways" },
    });
    nextPicked = "C:\\GIS\\highways_2026.gpkg";
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.browseButton }));
    await waitFor(() => {
      assert.equal(
        screen.getByLabelText<HTMLInputElement>(en.addDataHub.quickData.locationLabel).value,
        "C:\\GIS\\highways_2026.gpkg",
      );
    });
    // Custom name stays intact when picking a replacement file.
    assert.equal(
      screen.getByLabelText<HTMLInputElement>(en.addDataHub.quickData.nameLabel).value,
      "State Highways",
    );
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.updateButton }));

    assert.ok(screen.getByText("State Highways"));
    assert.ok(screen.getByText("C:\\GIS\\highways_2026.gpkg"));
    assert.equal(readQuickDataEntries()[0]?.name, "State Highways");

    // Remove entry cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Remove State Highways" }));
    assert.equal(screen.queryByText("State Highways"), null);
    assert.equal(readQuickDataEntries().length, 0);
  });

  it("registers network file paths alongside URL-based Quick Data entries and opens URL entries", () => {
    const forms: Array<{ kind: string; url?: string }> = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url } = (event as CustomEvent<OpenAddDataDetail>).detail;
      forms.push({ kind, url });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      renderHub({ desktopRuntime: true });
      openHub();

      // Add a UNC network file path.
      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
      fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
        target: { value: "\\\\fileserver\\gis\\shared_parcels.geojson" },
      });
      fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
        target: { value: "Shared Parcels" },
      });
      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

      // Add a URL entry via Save to Quick Data from the search bar.
      fireEvent.change(
        screen.getByRole("textbox", { name: en.addDataHub.searchOrPastePlaceholder }),
        { target: { value: "https://data.example.com/city/buildings.pmtiles" } },
      );
      fireEvent.click(
        screen.getByRole("button", { name: en.addDataHub.localFile.saveToQuickData }),
      );
      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

      const quickSection = screen.getByTestId("quick-data-section");
      assert.ok(within(quickSection).getByText(en.addDataHub.quickData.badgeNetworkFile));
      assert.ok(within(quickSection).getByText(en.addDataHub.quickData.badgeUrl));
      assert.ok(within(quickSection).getByText("Shared Parcels"));
      assert.ok(within(quickSection).getByText("buildings"));

      // Clicking the URL Quick Data entry dispatches to the PMTiles form.
      fireEvent.click(within(quickSection).getByText("buildings"));
      assert.deepEqual(forms, [
        { kind: "pmtiles", url: "https://data.example.com/city/buildings.pmtiles" },
      ]);
    } finally {
      window.removeEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    }
  });

  it("displays clear errors when a referenced local file is missing or inaccessible and offers Edit source", async () => {
    renderHub({
      desktopRuntime: true,
      onAddFilePath: async () =>
        "Could not read local file: No such file or directory (os error 2)",
    });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/moved_file.geojson" },
    });
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
      target: { value: "Moved Dataset" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

    fireEvent.click(screen.getByText("Moved Dataset"));

    const alert = await screen.findByRole("alert");
    assert.ok(alert.textContent?.includes("Moved Dataset"));
    assert.ok(alert.textContent?.includes("/data/moved_file.geojson"));
    assert.ok(alert.textContent?.includes("could not be found"));

    // Clicking "Edit source" opens the edit form for that entry.
    fireEvent.click(
      within(alert).getByRole("button", { name: en.addDataHub.quickData.editSourceAction }),
    );
    assert.equal(
      screen.getByLabelText<HTMLInputElement>(en.addDataHub.quickData.locationLabel).value,
      "/data/moved_file.geojson",
    );
  });

  it("handles browser runtime gracefully by disabling Browse and explaining local-path limits", async () => {
    renderHub({ desktopRuntime: false });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    const browseBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: en.addDataHub.quickData.browseButton,
    });
    assert.equal(browseBtn.disabled, true);
    assert.equal(browseBtn.title, en.addDataHub.quickData.browseDesktopOnlyTitle);

    // Users can still save a path entry, and clicking it explains desktop requirement cleanly.
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/local_parks.geojson" },
    });
    assert.ok(screen.getByText(en.addDataHub.quickData.browserPathHint));
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

    fireEvent.click(screen.getByText("local_parks"));
    const alert = await screen.findByRole("alert");
    assert.ok(alert.textContent?.includes(en.addDataHub.quickData.loadError.desktopOnly));
  });

  it("detects pasted local paths in the search input and filters saved Quick Data entries", async () => {
    const added: Array<{ path: string; layerName?: string }> = [];
    renderHub({
      desktopRuntime: true,
      onAddFilePath: async (path, options) => {
        added.push({ path, layerName: options?.layerName });
        return null;
      },
    });
    openHub("/data/zoning.tif");

    assert.ok(screen.getByText(en.addDataHub.localFile.rasterLabel));
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.localFile.saveToQuickData }));
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

    // Add directly via detected card button.
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.localFile.addFile }));
    await waitFor(() => {
      assert.deepEqual(added, [{ path: "/data/zoning.tif", layerName: "zoning" }]);
    });

    // Reopen and search for the saved Quick Data entry by name.
    openHub();
    fireEvent.change(
      screen.getByRole("textbox", { name: en.addDataHub.searchOrPastePlaceholder }),
      { target: { value: "zoning" } },
    );
    assert.ok(screen.getByText("zoning"));
    assert.equal(screen.queryByText(en.addDataHub.noMatchingSources), null);
  });

  it("validates empty, traversal, and unsupported file entries cleanly in the Quick Data form", () => {
    renderHub({ desktopRuntime: true });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.empty));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/../secret.geojson" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.pathTraversal));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/notes.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.unsupportedFileType));
  });
});
