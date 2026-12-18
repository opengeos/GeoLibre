import { act, fireEvent, render, screen, useAppStore, waitFor, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import {
  MAX_QUICK_DATA_ENTRIES,
  QUICK_DATA_STORAGE_KEY,
  readQuickDataEntries,
  resetQuickDataSessionFallbackForTests,
  writeQuickDataEntries,
} from "../apps/geolibre-desktop/src/lib/quick-data-sources";
import type { OpenAddDataDetail } from "../apps/geolibre-desktop/src/components/layout/add-data/open-add-data";
import type { AddLayerHandlers } from "../apps/geolibre-desktop/src/components/layout/toolbar/constants";

const { AddDataHubDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/AddDataHubDialog");
const { OPEN_ADD_DATA_EVENT, openAddDataHub } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/open-add-data");

interface RenderOptions {
  desktopRuntime?: boolean;
  masBuild?: boolean;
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
      masBuild: options.masBuild ?? false,
      onAddFilePath: options.onAddFilePath,
      onPickLocalFile: options.onPickLocalFile,
    }),
  );
  return { ...result, opened };
}

const openHub = (initialQuery?: string) => act(() => openAddDataHub(initialQuery));

describe("AddDataHubDialog Quick Data local file paths", () => {
  afterEach(() => {
    resetQuickDataSessionFallbackForTests();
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

  it("registers mounted network drive paths alongside URL entries, blocks raw UNC paths, and clears consumed draft seeds on close", () => {
    const forms: Array<{ kind: string; url?: string }> = [];
    const onOpenAddData = (event: Event) => {
      const { kind, url } = (event as CustomEvent<OpenAddDataDetail>).detail;
      forms.push({ kind, url });
    };
    window.addEventListener(OPEN_ADD_DATA_EVENT, onOpenAddData);
    try {
      renderHub({ desktopRuntime: true });
      openHub();

      // Pasting a raw UNC path explains the security block and does not offer Save/Add.
      fireEvent.change(
        screen.getByRole("textbox", { name: en.addDataHub.searchOrPastePlaceholder }),
        { target: { value: "\\\\fileserver\\gis\\shared_parcels.geojson" } },
      );
      assert.ok(screen.getByText(en.addDataHub.localFile.uncBlockedLabel));
      assert.ok(screen.getByText(en.addDataHub.localFile.uncBlockedHint));
      assert.equal(
        screen.queryByRole("button", { name: en.addDataHub.localFile.saveToQuickData }),
        null,
      );

      // Register a mounted network drive path (Z:\...) cleanly.
      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
      fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
        target: { value: "Z:\\gis\\shared_parcels.geojson" },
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
      assert.ok(within(quickSection).getByText(en.addDataHub.quickData.badgeLocalFile));
      assert.ok(within(quickSection).getByText(en.addDataHub.quickData.badgeUrl));
      assert.ok(within(quickSection).getByText("Shared Parcels"));
      assert.ok(within(quickSection).getByText("buildings"));

      // Clicking the URL Quick Data entry dispatches to the PMTiles form and closes the hub.
      fireEvent.click(within(quickSection).getByText("buildings"));
      assert.deepEqual(forms, [
        { kind: "pmtiles", url: "https://data.example.com/city/buildings.pmtiles" },
      ]);

      // Reopening the hub must NOT replay the previously consumed Save to Quick Data draft form.
      openHub();
      assert.equal(screen.queryByTestId("quick-data-form"), null);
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

  it("validates empty, traversal, UNC, MAS loose shapefile, unsupported file, and limit-reached states", () => {
    renderHub({ desktopRuntime: true, masBuild: true });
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
      target: { value: "\\\\fileserver\\gis\\roads.geojson" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.uncPathBlocked));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/roads.shp" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.masMultiFileDataset));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/roads.tab" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.masMultiFileDataset));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "https://user:secret@gis.example.gov/wms" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.urlCredentialsNotAllowed));

    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/notes.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.ok(screen.getByText(en.addDataHub.quickData.validation.unsupportedFileType));
  });

  it("redacts embedded URL credentials before seeding Quick Data from a pasted URL", () => {
    renderHub({ desktopRuntime: true });
    openHub("https://gis.example.gov/server/rest/services/Roads/FeatureServer/0?token=topsecret");

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.localFile.saveToQuickData }));
    const locationInput = screen.getByLabelText<HTMLInputElement>(
      en.addDataHub.quickData.locationLabel,
    );
    assert.equal(
      locationInput.value,
      "https://gis.example.gov/server/rest/services/Roads/FeatureServer/0",
    );
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
    assert.equal(readQuickDataEntries().length, 1);
    assert.equal(
      readQuickDataEntries()[0].location,
      "https://gis.example.gov/server/rest/services/Roads/FeatureServer/0",
    );
  });

  it("blocks adding a 101st Quick Data source without evicting saved entries, while still allowing edits", () => {
    const fullEntries = Array.from({ length: MAX_QUICK_DATA_ENTRIES }, (_, idx) => ({
      id: `item-${idx}`,
      name: `Dataset ${idx}`,
      type: "file" as const,
      location: `/data/dataset_${idx}.geojson`,
    }));
    writeQuickDataEntries(fullEntries);

    renderHub({ desktopRuntime: true });
    openHub();

    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
      target: { value: "/data/extra.geojson" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));

    const alert = screen.getByRole("alert");
    assert.ok(alert.textContent?.includes(String(MAX_QUICK_DATA_ENTRIES)));
    assert.equal(readQuickDataEntries().length, MAX_QUICK_DATA_ENTRIES);
    assert.equal(
      readQuickDataEntries()[MAX_QUICK_DATA_ENTRIES - 1].id,
      `item-${MAX_QUICK_DATA_ENTRIES - 1}`,
    );

    // Editing an existing entry at the limit succeeds.
    fireEvent.click(screen.getByRole("button", { name: "Edit Dataset 0" }));
    fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
      target: { value: "Dataset Zero" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.updateButton }));
    assert.equal(readQuickDataEntries()[0].name, "Dataset Zero");
  });

  it("preserves session-only entries across hub close and reopen when localStorage writes fail", () => {
    const originalSetItem = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    try {
      renderHub({ desktopRuntime: true });
      openHub();

      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.addButton }));
      fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.locationLabel), {
        target: { value: "/data/session_only.geojson" },
      });
      fireEvent.change(screen.getByLabelText(en.addDataHub.quickData.nameLabel), {
        target: { value: "Session Only" },
      });
      fireEvent.click(screen.getByRole("button", { name: en.addDataHub.quickData.saveButton }));
      assert.ok(screen.getByText("Session Only"));

      // Close and reopen the hub: the session-only entry must still be visible.
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      openHub();
      assert.ok(screen.getByText("Session Only"));
    } finally {
      window.localStorage.setItem = originalSetItem;
    }
  });

  it("ignores stale load completions after the hub is dismissed/reopened or the project changes", async () => {
    let resolveLoad: ((value: string | null) => void) | null = null;
    renderHub({
      desktopRuntime: true,
      onAddFilePath: () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve;
        }),
    });
    openHub("/data/slow_layer.geojson");

    // Start loading, then dismiss and reopen the hub before the load settles.
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.localFile.addFile }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    openHub();

    // Even when the earlier load settles with an error or success, the newly
    // reopened hub stays open and receives no stale error alert.
    await act(async () => {
      resolveLoad?.("Could not read local file: No such file or directory (os error 2)");
    });
    assert.ok(screen.getByRole("dialog"));
    assert.equal(screen.queryByRole("alert"), null);

    // Repeat with a project switch while another load is in flight.
    resolveLoad = null;
    openHub("/data/slow_layer_2.geojson");
    fireEvent.click(screen.getByRole("button", { name: en.addDataHub.localFile.addFile }));
    act(() => {
      useAppStore.setState({ projectGeneration: useAppStore.getState().projectGeneration + 1 });
    });
    await act(async () => {
      resolveLoad?.(null);
    });
    // Dialog stayed open (stale success did not close it across the project switch).
    assert.ok(screen.getByRole("dialog"));
  });
});
