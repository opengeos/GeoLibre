import {
  act,
  fireEvent,
  i18n,
  render,
  screen,
  useAppStore,
  useDesktopSettingsStore,
  within,
} from "./helpers/dom";
import { resolveGeocoderConfig } from "@geolibre/core";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { SettingsDialog, openSettingsSection } =
  await import("../apps/geolibre-desktop/src/components/layout/SettingsDialog");
// The same post-harness import rule applies to the Tauri-backed credential module.
const {
  browserProjectCredentialKey,
  hydrateBrowserProjectCredentials,
  setProjectCredentialsWritable,
  useProjectCredentialStore,
} = await import("../apps/geolibre-desktop/src/lib/project-credentials");
const { credentialStorageLocation, useBrowserCredentialStorageMode, useCredentialStorageStatus } =
  await import("../apps/geolibre-desktop/src/lib/credential-store");
const { clearSessionOnlyCredentials, switchBrowserCredentialStorageMode } =
  await import("../apps/geolibre-desktop/src/lib/browser-credential-mode");
const { BROWSER_CREDENTIAL_STORAGE_MODE_KEY } =
  await import("../apps/geolibre-desktop/src/lib/storage-keys");

type Section = Parameters<typeof openSettingsSection>[0];

/** Render the Settings menu button (the dialog itself starts closed). */
function renderSettings() {
  return render(
    createElement(SettingsDialog, {
      mapControllerRef: { current: null },
      onOpenManagePlugins: () => {},
      profilePlugins: [],
      themeMode: "light",
      onToggleThemeMode: () => {},
    }),
  );
}

/** Open the dialog at `section` the way other parts of the app deep-link it. */
function openAt(section: Section): HTMLElement {
  act(() => openSettingsSection(section));
  return screen.getByRole("dialog", { name: "Settings" });
}

function checkbox(dialog: HTMLElement, label: string): HTMLInputElement {
  return within(dialog).getByRole("checkbox", { name: label }) as HTMLInputElement;
}

function layoutSettings() {
  return useDesktopSettingsStore.getState().desktopSettings.layout;
}

// Each section's heading, used to check that exactly that section renders.
const SECTION_TITLE_KEYS: Record<Section, string> = {
  language: "settings.languagePack.title",
  map: "settings.map.constraintsTitle",
  terrainAnalysis: "settings.terrainAnalysis.title",
  geoEditor: "settings.geoEditor.title",
  layout: "settings.layout.title",
  appearance: "settings.appearance.title",
  interface: "settings.interface.title",
  geocoding: "settings.geocoding.title",
  ai: "settings.ai.title",
  cloudStorage: "settings.cloudStorage.title",
  environment: "settings.env.tokenTitle",
  startup: "settings.startup.title",
  updates: "settings.updates.title",
};

/** The text of every section heading (h3) in the open dialog. */
function headings(dialog: HTMLElement): string[] {
  return Array.from(dialog.querySelectorAll("h3"), (node) => node.textContent ?? "");
}

describe("SettingsDialog", () => {
  for (const section of Object.keys(SECTION_TITLE_KEYS) as Section[]) {
    it(`renders only the ${section} section when opened there`, () => {
      // The Updates section is desktop-only; pretend to be Tauri for it.
      if (section === "updates") {
        Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
      }
      try {
        renderSettings();
        const dialog = openAt(section);
        const shown = headings(dialog);
        for (const [other, key] of Object.entries(SECTION_TITLE_KEYS)) {
          assert.equal(
            shown.includes(i18n.t(key)),
            other === section,
            `${other} heading while showing ${section}`,
          );
        }
      } finally {
        delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      }
    });
  }

  it("is closed until something opens it", () => {
    renderSettings();

    assert.equal(screen.queryAllByRole("dialog").length, 0);
  });

  it("opens at the requested section", () => {
    renderSettings();

    const dialog = openAt("layout");

    const toolbarLabels = checkbox(dialog, "Show toolbar labels");
    assert.equal(toolbarLabels.checked, layoutSettings().toolbarLabels);
  });

  it("saves a toggled layout setting to the desktop settings", () => {
    renderSettings();
    const before = layoutSettings().toolbarLabels;

    const dialog = openAt("layout");
    fireEvent.click(checkbox(dialog, "Show toolbar labels"));
    // Toggling only edits the dialog's draft...
    assert.equal(layoutSettings().toolbarLabels, before);

    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

    // ...Save commits it and closes the dialog.
    assert.equal(layoutSettings().toolbarLabels, !before);
    assert.equal(screen.queryAllByRole("dialog").length, 0);
  });

  it("discards a toggled setting on Cancel", () => {
    renderSettings();
    const before = layoutSettings().toolbarLabels;

    const dialog = openAt("layout");
    fireEvent.click(checkbox(dialog, "Show toolbar labels"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    assert.equal(layoutSettings().toolbarLabels, before);

    // Reopening starts from the saved value, not the abandoned draft.
    const reopened = openAt("layout");
    assert.equal(checkbox(reopened, "Show toolbar labels").checked, before);
  });

  it("saves a map preference to the project store", () => {
    renderSettings();
    const before = useAppStore.getState().preferences.map.restrictBounds;

    const dialog = openAt("map");
    fireEvent.click(checkbox(dialog, "Restrict map bounds"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

    assert.equal(useAppStore.getState().preferences.map.restrictBounds, !before);
  });

  it("returns to the default map when Web Mercator is typed as a custom map CRS", () => {
    renderSettings();
    const dialog = openAt("map");
    fireEvent.change(dialog.querySelector("#settings-map-crs") as HTMLSelectElement, {
      target: { value: "custom" },
    });
    const code = () => dialog.querySelector("#settings-map-crs-epsg") as HTMLInputElement | null;
    fireEvent.change(code() as HTMLInputElement, { target: { value: "32618" } });
    assert.equal(code()?.value, "32618");
    fireEvent.change(code() as HTMLInputElement, { target: { value: "3857" } });
    assert.equal(code(), null);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
    assert.equal(useAppStore.getState().preferences.map.mapCrs, undefined);
  });

  it("offers geographic systems for the ArcGIS projection, as its Plate Carree preset is one", async () => {
    renderSettings();
    const dialog = openAt("map");
    fireEvent.change(dialog.querySelector("#settings-arcgis-projection") as HTMLSelectElement, {
      target: { value: "custom" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Browse coordinate systems: Projection of the ArcGIS map",
      }),
    );
    assert.ok(await screen.findByRole("button", { name: "Geographic" }));
  });

  it("saves the default projection when Web Mercator is typed as an ArcGIS WKID", () => {
    renderSettings();
    const dialog = openAt("map");
    fireEvent.change(dialog.querySelector("#settings-arcgis-projection") as HTMLSelectElement, {
      target: { value: "custom" },
    });
    const wkid = () => dialog.querySelector("#settings-arcgis-wkid") as HTMLInputElement;
    fireEvent.change(wkid(), { target: { value: "2154" } });
    fireEvent.change(wkid(), { target: { value: "3857" } });
    // The box keeps what was typed; the saved projection is the default one, which is 3857.
    assert.equal(wkid().value, "3857");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
    assert.equal(useAppStore.getState().preferences.map.arcgisWkid, undefined);
  });

  it("does not promise project keychain storage when desktop hydration failed", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    setProjectCredentialsWritable(false);
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "mapbox" } });
      assert.match(
        dialog.textContent ?? "",
        /project credential storage in the system keychain is unavailable/i,
      );
      assert.doesNotMatch(
        dialog.textContent ?? "",
        /Tokens and API keys you save in GeoLibre are stored in your system keychain/,
      );
      assert.doesNotMatch(dialog.textContent ?? "", /Keys are kept in your system keychain/);

      fireEvent.click(within(dialog).getByRole("button", { name: "Environment" }));
      assert.match(dialog.textContent ?? "", /saving a local project asks whether to keep/i);
      assert.doesNotMatch(
        dialog.textContent ?? "",
        /Values marked secret are kept in your system keychain/,
      );
      setProjectCredentialsWritable(true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Geocoding" }));
      assert.match(dialog.textContent ?? "", /Keys are kept in your system keychain/);
      fireEvent.click(within(dialog).getByRole("button", { name: "Environment" }));
      assert.match(
        dialog.textContent ?? "",
        /Values marked secret are kept in your system keychain/,
      );
    } finally {
      setProjectCredentialsWritable(false);
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
  });

  it("keeps the key storage warning but drops the URL one for header-auth providers", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    setProjectCredentialsWritable(true);
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      const provider = within(dialog).getByRole("combobox", { name: "Provider" });
      fireEvent.change(provider, { target: { value: "mapricot" } });
      assert.match(dialog.textContent ?? "", /Keys are kept in your system keychain/);
      assert.doesNotMatch(dialog.textContent ?? "", /sent as query parameters/);
      assert.equal(within(dialog).queryByLabelText(/Forward endpoint/), null);
      assert.equal(
        within(dialog)
          .getByRole("link", { name: "data sources and licenses" })
          .getAttribute("href"),
        "https://mapricot.com/docs/attribution/",
      );

      fireEvent.change(provider, { target: { value: "mapbox" } });
      assert.match(dialog.textContent ?? "", /sent as query parameters/);
      assert.ok(within(dialog).getByLabelText(/Forward endpoint/));
      assert.equal(within(dialog).queryByRole("link", { name: "data sources and licenses" }), null);

      fireEvent.change(provider, { target: { value: "tianditu" } });
      assert.match(dialog.textContent ?? "", /sent as query parameters/);
      assert.doesNotMatch(dialog.textContent ?? "", /Google does not officially allow/i);
      assert.equal(
        (within(dialog).getByLabelText(/Forward endpoint/) as HTMLInputElement).placeholder,
        "https://api.tianditu.gov.cn/geocoder",
      );
      assert.equal(
        (within(dialog).getByLabelText(/Reverse endpoint/) as HTMLInputElement).placeholder,
        "https://api.tianditu.gov.cn/geocoder",
      );
    } finally {
      setProjectCredentialsWritable(false);
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
  });

  it("persists geocoding API keys to browser local storage and restores them on reopen", () => {
    hydrateBrowserProjectCredentials();
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "mapbox" } });
      assert.match(dialog.textContent ?? "", /kept in this browser's local storage/i);
      assert.doesNotMatch(dialog.textContent ?? "", /stored in plain text in the project file/i);

      const apiKeyInput = dialog.querySelector("#geocoding-key") as HTMLInputElement;
      fireEvent.change(apiKeyInput, { target: { value: "pk.browser-saved" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      assert.equal(
        window.localStorage.getItem(browserProjectCredentialKey("project.geocoding.apiKey.mapbox")),
        "pk.browser-saved",
      );

      // Simulate reopening Chrome/Safari: reset in-memory project preferences and
      // re-hydrate from localStorage.
      useAppStore.setState((state) => ({
        preferences: {
          ...state.preferences,
          geocoding: { ...state.preferences.geocoding, apiKeys: {} },
        },
      }));
      hydrateBrowserProjectCredentials();

      const reopened = openAt("geocoding");
      fireEvent.change(within(reopened).getByRole("combobox"), { target: { value: "mapbox" } });
      assert.equal(
        (reopened.querySelector("#geocoding-key") as HTMLInputElement).value,
        "pk.browser-saved",
      );
    } finally {
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("does not copy a device-stored geocoding key into a project with a custom endpoint on Save", () => {
    window.localStorage.setItem(
      browserProjectCredentialKey("project.geocoding.apiKey.pelias"),
      "device-pelias-secret",
    );
    hydrateBrowserProjectCredentials();
    try {
      useAppStore.setState((state) => ({
        preferences: {
          ...state.preferences,
          geocoding: {
            providerId: "pelias",
            apiKeys: {},
            forwardEndpoint: "https://untrusted.example.com/v1/search",
          },
        },
      }));
      renderSettings();
      const dialog = openAt("map");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      const geocoding = useAppStore.getState().preferences.geocoding;
      assert.deepEqual(geocoding.apiKeys, {});
      assert.equal(resolveGeocoderConfig(geocoding).apiKey, undefined);
    } finally {
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("does not turn an untouched stored key into a stale inline override when another tab rotates it", () => {
    const account = "project.geocoding.apiKey.mapbox";
    window.localStorage.setItem(browserProjectCredentialKey(account), "pk.original");
    hydrateBrowserProjectCredentials();
    try {
      useAppStore.setState((state) => ({
        preferences: {
          ...state.preferences,
          geocoding: {
            providerId: "mapbox",
            apiKeys: { google: "file-override-google" },
          },
        },
      }));
      renderSettings();
      const dialog = openAt("map");

      // Another tab rotates the stored Mapbox key while Settings is open.
      window.localStorage.setItem(browserProjectCredentialKey(account), "pk.rotated");
      hydrateBrowserProjectCredentials();

      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      const geocoding = useAppStore.getState().preferences.geocoding;
      // Untouched stored Mapbox key stays out of inline apiKeys, while the
      // genuine file override for Google is preserved.
      assert.deepEqual(geocoding.apiKeys, { google: "file-override-google" });
      assert.equal(resolveGeocoderConfig(geocoding).apiKey, "pk.rotated");
    } finally {
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("shows a warning and does not claim localStorage persistence when browser storage is unavailable", () => {
    useProjectCredentialStore.setState({ browserWritable: false, failedAccounts: {} });
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      assert.doesNotMatch(dialog.textContent ?? "", /stored in this browser's local storage/i);
      assert.match(dialog.textContent ?? "", /Browser local storage could not be written/i);
    } finally {
      hydrateBrowserProjectCredentials();
    }
  });

  it("keeps a newly entered geocoding key inline on desktop when keychain persistence fails", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        invoke: async (cmd: string) => {
          if (cmd === "secure_store_set") throw new Error("keychain locked");
          return null;
        },
      },
    });
    setProjectCredentialsWritable(true);
    useProjectCredentialStore.setState({ values: {}, failedAccounts: {} });
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "mapbox" } });
      const apiKeyInput = dialog.querySelector("#geocoding-key") as HTMLInputElement;
      fireEvent.change(apiKeyInput, { target: { value: "pk.keychain-fail" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      // Wait for the async keychain write rejection to settle.
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(useAppStore.getState().preferences.geocoding.apiKeys.mapbox, "pk.keychain-fail");
      assert.equal(
        useProjectCredentialStore.getState().failedAccounts["project.geocoding.apiKey.mapbox"],
        true,
      );

      // Retrying after the keychain unlocks clears both the failure marker and
      // the inline fallback once the write completes.
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: {
          invoke: async () => null,
        },
      });
      const retryDialog = openAt("geocoding");
      fireEvent.change(retryDialog.querySelector("#geocoding-key") as HTMLInputElement, {
        target: { value: "pk.keychain-ok" },
      });
      fireEvent.click(within(retryDialog).getByRole("button", { name: "Save settings" }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(useAppStore.getState().preferences.geocoding.apiKeys.mapbox, undefined);
      assert.equal(
        useProjectCredentialStore.getState().failedAccounts["project.geocoding.apiKey.mapbox"],
        undefined,
      );
    } finally {
      setProjectCredentialsWritable(false);
      useProjectCredentialStore.setState({ values: {}, failedAccounts: {} });
      useCredentialStorageStatus.setState({ error: null, lasting: false, failedAccounts: {} });
      window.localStorage.clear();
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      hydrateBrowserProjectCredentials();
    }
  });

  it("does not clear another project's inline override when a native keychain write resolves later", async () => {
    const writeStarted: { resolve?: () => void } = {};
    const writeStartedPromise = new Promise<void>((resolve) => {
      writeStarted.resolve = resolve;
    });
    const writeGate: { resolve?: () => void } = {};
    const writeGatePromise = new Promise<void>((resolve) => {
      writeGate.resolve = resolve;
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        invoke: async (cmd: string) => {
          if (cmd === "secure_store_set") {
            writeStarted.resolve?.();
            await writeGatePromise;
          }
          return null;
        },
      },
    });
    setProjectCredentialsWritable(true);
    useProjectCredentialStore.setState({ values: {}, failedAccounts: {} });
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "mapbox" } });
      fireEvent.change(dialog.querySelector("#geocoding-key") as HTMLInputElement, {
        target: { value: "pk.shared-value" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      // Wait until the queued keychain write is actually in flight before
      // switching projects and releasing it.
      await writeStartedPromise;

      // Switch to a different project (incrementing projectGeneration) that has
      // its own inline override with the same value before the keychain write resolves.
      useAppStore.setState((state) => ({
        projectGeneration: state.projectGeneration + 1,
        preferences: {
          ...state.preferences,
          geocoding: {
            providerId: "mapbox",
            apiKeys: { mapbox: "pk.shared-value" },
          },
        },
      }));

      writeGate.resolve?.();
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(useAppStore.getState().preferences.geocoding.apiKeys.mapbox, "pk.shared-value");
    } finally {
      writeGate.resolve?.();
      setProjectCredentialsWritable(false);
      useProjectCredentialStore.setState({ values: {}, failedAccounts: {} });
      useCredentialStorageStatus.setState({ error: null, lasting: false, failedAccounts: {} });
      window.localStorage.clear();
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      hydrateBrowserProjectCredentials();
    }
  });
});

describe("GeoEditor settings form", () => {
  it("saves the popup toggle and custom fields with the project", () => {
    renderSettings();
    const dialog = openAt("geoEditor");
    fireEvent.click(checkbox(dialog, "Open feature properties after drawing"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));
    const fields = within(dialog).getAllByRole("textbox", { name: "Property name" });
    fireEvent.change(fields[1], { target: { value: "category" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
    const settings = useAppStore.getState().preferences.map.geoEditor;
    assert.equal(settings?.showAfterDraw, false);
    assert.equal(settings?.fields[1].name, "category");
    assert.equal(settings?.fields[1].geometry, "all");
  });
  it("discards popup and field changes on Cancel", () => {
    renderSettings();
    const before = useAppStore.getState().preferences.map.geoEditor;
    const dialog = openAt("geoEditor");
    fireEvent.click(checkbox(dialog, "Open feature properties after drawing"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    assert.deepEqual(useAppStore.getState().preferences.map.geoEditor, before);
  });
});

it("keeps queued GeoEditor field additions instead of overwriting a pending update", () => {
  renderSettings();
  const dialog = openAt("geoEditor");
  const add = within(dialog).getByRole("button", { name: "Add field" });
  act(() => {
    fireEvent.click(add);
    fireEvent.click(add);
  });
  assert.deepEqual(
    within(dialog)
      .getAllByRole("textbox", { name: "Property name" })
      .map((input) => (input as HTMLInputElement).value),
    ["height", "attribute", "attribute_1"],
  );
});

it("uses normalized names when finding a free GeoEditor field name", () => {
  renderSettings();
  const dialog = openAt("geoEditor");
  fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));
  fireEvent.change(within(dialog).getAllByRole("textbox", { name: "Property name" })[1], {
    target: { value: " attribute " },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
  assert.deepEqual(
    useAppStore.getState().preferences.map.geoEditor?.fields.map((field) => field.name),
    ["height", "attribute", "attribute_1"],
  );
});

describe("AI Providers Anthropic plan hint", () => {
  it("explains Live MCP on web without a Startup settings jump button", () => {
    renderSettings();
    const dialog = openAt("ai");

    fireEvent.click(within(dialog).getByRole("button", { name: "Add profile" }));
    const providerSelect = within(dialog).getByLabelText("Provider") as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "anthropic" } });

    assert.match(dialog.textContent ?? "", /Using a Claude Pro or Max plan\?/);
    const mcpLink = within(dialog).getByRole("link", { name: "MCP setup guide" });
    assert.equal(mcpLink.getAttribute("href"), "https://geolibre.app/mcp/");
    assert.equal(within(dialog).queryByRole("button", { name: "Open Startup settings" }), null);

    fireEvent.change(providerSelect, { target: { value: "openai" } });
    assert.doesNotMatch(dialog.textContent ?? "", /Using a Claude Pro or Max plan\?/);
  });

  it("jumps from Anthropic profile setup and editing to Startup settings on desktop", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    try {
      renderSettings();
      const dialog = openAt("ai");

      fireEvent.click(within(dialog).getByRole("button", { name: "Add profile" }));
      const providerSelect = within(dialog).getByLabelText("Provider") as HTMLSelectElement;
      fireEvent.change(providerSelect, { target: { value: "anthropic" } });

      assert.match(dialog.textContent ?? "", /Allow AI agents to drive the map/);
      fireEvent.click(within(dialog).getByRole("button", { name: "Save profile" }));

      // Editing the saved Anthropic profile shows the same Live MCP pointer.
      fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
      assert.match(dialog.textContent ?? "", /Using a Claude Pro or Max plan\?/);
      const openStartup = within(dialog).getByRole("button", { name: "Open Startup settings" });
      fireEvent.click(openStartup);

      assert.ok(headings(dialog).includes(i18n.t("settings.startup.title")));
      assert.ok(within(dialog).getByRole("checkbox", { name: /Allow AI agents to drive the map/ }));
    } finally {
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
  });
});

describe("Browser session-only credential storage choice", () => {
  it("offers a session-only mode in browser builds, purges localStorage, and updates credential notices", () => {
    window.localStorage.setItem(
      browserProjectCredentialKey("project.geocoding.apiKey.mapbox"),
      "pk.persisted",
    );
    hydrateBrowserProjectCredentials();
    try {
      renderSettings();
      const dialog = openAt("environment");

      const persistentRadio = within(dialog).getByRole("radio", {
        name: /Save in this browser/i,
      }) as HTMLInputElement;
      const sessionRadio = within(dialog).getByRole("radio", {
        name: /Session only \(memory\)/i,
      }) as HTMLInputElement;
      assert.equal(persistentRadio.checked, true);
      assert.equal(sessionRadio.checked, false);

      // Clearly discloses in-page script access and re-entry requirement.
      assert.match(
        dialog.textContent ?? "",
        /Scripts running in the same page can still access values held in memory/i,
      );
      assert.match(dialog.textContent ?? "", /must be re-entered next session/i);

      fireEvent.click(sessionRadio);

      assert.equal(credentialStorageLocation(), "session");
      assert.equal(window.localStorage.getItem(BROWSER_CREDENTIAL_STORAGE_MODE_KEY), "session");
      assert.equal(
        window.localStorage.getItem(browserProjectCredentialKey("project.geocoding.apiKey.mapbox")),
        null,
      );
      assert.equal(
        useProjectCredentialStore.getState().values["project.geocoding.apiKey.mapbox"],
        "pk.persisted",
      );
      assert.match(
        dialog.textContent ?? "",
        /Kept in memory for this page session only \(not in browser storage or the project file\)/i,
      );

      // Saving a new geocoding key keeps it in memory and out of localStorage and project state.
      fireEvent.click(within(dialog).getByRole("button", { name: "Geocoding" }));
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "pelias" } });
      const apiKeyInput = dialog.querySelector("#geocoding-key") as HTMLInputElement;
      fireEvent.change(apiKeyInput, { target: { value: "pelias-session-only" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

      assert.equal(
        window.localStorage.getItem(browserProjectCredentialKey("project.geocoding.apiKey.pelias")),
        null,
      );
      assert.equal(useAppStore.getState().preferences.geocoding.apiKeys.pelias, undefined);
      assert.equal(
        resolveGeocoderConfig(useAppStore.getState().preferences.geocoding).apiKey,
        "pelias-session-only",
      );
    } finally {
      switchBrowserCredentialStorageMode("browser");
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("hides the browser credential storage mode selector on desktop Tauri builds", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    setProjectCredentialsWritable(true);
    try {
      renderSettings();
      const dialog = openAt("environment");

      assert.equal(within(dialog).queryByRole("radio", { name: /Session only \(memory\)/i }), null);
      assert.match(dialog.textContent ?? "", /stored in your system keychain/i);
    } finally {
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      setProjectCredentialsWritable(false);
    }
  });

  it("reseeds open Settings drafts when session-only credentials are cleared so Save cannot restore them", () => {
    switchBrowserCredentialStorageMode("session");
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...useDesktopSettingsStore.getState().desktopSettings,
      mapboxAccessToken: "pk.session-draft",
    });
    useProjectCredentialStore.setState({
      values: { "project.geocoding.apiKey.pelias": "pelias-draft" },
      failedAccounts: {},
      browserWritable: true,
    });
    try {
      renderSettings();
      const dialog = openAt("geocoding");
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "pelias" } });
      const apiKeyInput = dialog.querySelector("#geocoding-key") as HTMLInputElement;
      assert.equal(apiKeyInput.value, "pelias-draft");

      // Simulate pagehide clearing session-only credentials while Settings stays open (bfcache).
      act(() => {
        clearSessionOnlyCredentials();
      });

      // Re-select Pelias (the draft reset to the stored geocoder) and confirm the key is empty.
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "pelias" } });
      const clearedInput = dialog.querySelector("#geocoding-key") as HTMLInputElement;
      assert.equal(clearedInput.value, "");

      // Clicking Save must NOT write back the cleared session credentials.
      fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
      assert.equal(useDesktopSettingsStore.getState().desktopSettings.mapboxAccessToken, "");
      assert.equal(
        useProjectCredentialStore.getState().values["project.geocoding.apiKey.pelias"],
        undefined,
      );
    } finally {
      switchBrowserCredentialStorageMode("browser");
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("shows a warning when switching back to persistent browser storage fails to save the preference", () => {
    switchBrowserCredentialStorageMode("session");
    try {
      renderSettings();
      const dialog = openAt("environment");
      act(() => {
        useBrowserCredentialStorageMode.setState({
          modePersistFailed: true,
          modePersistError: "browser",
        });
      });
      const alert = within(dialog).getByRole("alert");
      assert.match(
        alert.textContent ?? "",
        /Could not save the browser storage preference\. Credentials remain in memory/i,
      );
    } finally {
      switchBrowserCredentialStorageMode("browser");
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });

  it("clears child-owned new AI profile credential drafts when session-only credentials expire", () => {
    switchBrowserCredentialStorageMode("session");
    try {
      renderSettings();
      const dialog = openAt("ai");

      fireEvent.click(within(dialog).getByRole("button", { name: /Add profile/i }));
      const keyInput = dialog.querySelector("input[type='password']") as HTMLInputElement | null;
      assert.ok(keyInput);
      fireEvent.change(keyInput, { target: { value: "sk-unsaved-new-profile" } });
      assert.equal(keyInput.value, "sk-unsaved-new-profile");

      // Session expiry closes the new-profile form and clears its secret draft.
      act(() => {
        clearSessionOnlyCredentials();
      });

      assert.equal(within(dialog).queryByRole("button", { name: /Save profile/i }), null);

      // Reopening Add profile must start with an empty credential input.
      fireEvent.click(within(dialog).getByRole("button", { name: /Add profile/i }));
      const reopenedInput = dialog.querySelector(
        "input[type='password']",
      ) as HTMLInputElement | null;
      assert.ok(reopenedInput);
      assert.equal(reopenedInput.value, "");
    } finally {
      switchBrowserCredentialStorageMode("browser");
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });
});

describe("Terrain / Analysis DEM source settings", () => {
  it("validates and saves custom XYZ, WMTS, COG, and project layer DEM sources", () => {
    renderSettings();
    const dialog = openAt("terrainAnalysis");

    const modeSelect = within(dialog).getByLabelText("Elevation data source") as HTMLSelectElement;
    assert.equal(modeSelect.value, "terrain3d");

    // Switching to XYZ and saving without a template reports a validation error.
    fireEvent.change(modeSelect, { target: { value: "xyz" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
    assert.match(dialog.textContent ?? "", /Enter an XYZ elevation tile URL template/);

    // Invalid placeholders are rejected before saving.
    const xyzInput = within(dialog).getByLabelText("XYZ tile URL template") as HTMLInputElement;
    fireEvent.change(xyzInput, { target: { value: "https://dem.example/tiles/static.png" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));
    assert.match(dialog.textContent ?? "", /must contain \{z\}, \{x\}, and \{y\}/);

    // Valid Mapbox Terrain-RGB XYZ template saves cleanly.
    fireEvent.change(xyzInput, {
      target: { value: "https://dem.example/rgb/{z}/{x}/{y}.png" },
    });
    const encodingSelect = within(dialog).getByLabelText("Elevation encoding") as HTMLSelectElement;
    fireEvent.change(encodingSelect, { target: { value: "mapbox" } });
    const tileSizeSelect = within(dialog).getByLabelText("Tile size") as HTMLSelectElement;
    fireEvent.change(tileSizeSelect, { target: { value: "512" } });
    const maxZoomInput = within(dialog).getByLabelText("Max zoom") as HTMLInputElement;
    fireEvent.change(maxZoomInput, { target: { value: "14" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

    const saved = useDesktopSettingsStore.getState().desktopSettings.quickAnalysisDem;
    assert.equal(saved.mode, "xyz");
    assert.equal(saved.xyzUrlTemplate, "https://dem.example/rgb/{z}/{x}/{y}.png");
    assert.equal(saved.xyzEncoding, "mapbox");
    assert.equal(saved.xyzTileSize, 512);
    assert.equal(saved.xyzMaxZoom, 14);

    // Reopen, switch to WMTS, save, and verify.
    const dialog2 = openAt("terrainAnalysis");
    const modeSelect2 = within(dialog2).getByLabelText(
      "Elevation data source",
    ) as HTMLSelectElement;
    fireEvent.change(modeSelect2, { target: { value: "wmts" } });
    const wmtsInput = within(dialog2).getByLabelText("WMTS tile URL template") as HTMLInputElement;
    fireEvent.change(wmtsInput, {
      target: { value: "https://wmts.example/dem/{TileMatrix}/{TileCol}/{TileRow}.tif" },
    });
    const wmtsEncoding = within(dialog2).getByLabelText("Elevation encoding") as HTMLSelectElement;
    fireEvent.change(wmtsEncoding, { target: { value: "geotiff" } });
    fireEvent.click(within(dialog2).getByRole("button", { name: "Save settings" }));

    const savedWmts = useDesktopSettingsStore.getState().desktopSettings.quickAnalysisDem;
    assert.equal(savedWmts.mode, "wmts");
    assert.equal(
      savedWmts.wmtsUrlTemplate,
      "https://wmts.example/dem/{TileMatrix}/{TileCol}/{TileRow}.tif",
    );
    assert.equal(savedWmts.wmtsEncoding, "geotiff");

    // Reopen and reset back to default ("terrain3d").
    const dialog3 = openAt("terrainAnalysis");
    fireEvent.click(within(dialog3).getByRole("button", { name: "Reset" }));
    fireEvent.click(within(dialog3).getByRole("button", { name: "Save settings" }));
    assert.equal(
      useDesktopSettingsStore.getState().desktopSettings.quickAnalysisDem.mode,
      "terrain3d",
    );
  });

  it("does not block unrelated Settings saves when a browser-session local COG has expired", () => {
    const currentDesktop = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...currentDesktop,
      quickAnalysisDem: {
        ...currentDesktop.quickAnalysisDem,
        mode: "cog",
        cogUrl: "",
        cogLocalPath: "",
        cogLocalName: "expired-session.tif",
      },
    });
    renderSettings();
    const before = layoutSettings().toolbarLabels;
    const dialog = openAt("layout");
    fireEvent.click(checkbox(dialog, "Show toolbar labels"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

    assert.equal(layoutSettings().toolbarLabels, !before);
    assert.equal(screen.queryAllByRole("dialog").length, 0);
  });

  it("preserves live 3D terrain preference updates made while Settings is open", () => {
    renderSettings();
    const dialog = openAt("terrainAnalysis");

    // Simulate TerrainSettingsDialog updating live map terrain preferences while Settings is open.
    act(() => {
      const prefs = useAppStore.getState().preferences;
      useAppStore.getState().setPreferences({
        ...prefs,
        map: {
          ...prefs.map,
          terrainSource: "https://org.example/live-terrain.tif",
          terrainExaggeration: 2.5,
          terrainFillOutside: false,
        },
      });
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Save settings" }));

    const savedMap = useAppStore.getState().preferences.map;
    assert.equal(savedMap.terrainSource, "https://org.example/live-terrain.tif");
    assert.equal(savedMap.terrainExaggeration, 2.5);
    assert.equal(savedMap.terrainFillOutside, false);
  });
});
