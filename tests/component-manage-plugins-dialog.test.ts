import {
  fireEvent,
  mockFetch,
  render,
  screen,
  useDesktopSettingsStore,
  waitFor,
  within,
} from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { PLUGIN_API_VERSION } from "../packages/plugins/src/plugin-api-version";

// Loaded after the harness so the dialog's CSS imports and Vite globals resolve.
const { ManagePluginsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/ManagePluginsDialog");

const HEATMAP_URL = "https://plugins.example.com/heatmap/plugin.json";
const TIDES_URL = "https://plugins.example.com/tides/plugin.json";
// Registry entries need a reviewed bundle hash to be installable.
const HASH = `v2:${"ab".repeat(32)}`;

const REGISTRY = {
  plugins: [
    {
      id: "test-heatmap",
      name: "Test Heatmap",
      version: "1.2.0",
      manifestUrl: HEATMAP_URL,
      description: "Density surfaces from points",
      author: "Mapper",
      bundleSha256: HASH,
    },
    {
      id: "test-tides",
      name: "Test Tides",
      version: "0.4.0",
      manifestUrl: TIDES_URL,
      description: "Tide gauge readings",
      bundleSha256: HASH,
    },
  ],
};

/** Serve the plugin registry (or a failure) and count registry requests. */
function registry(response: { status: number; body: unknown }) {
  let requests = 0;
  mockFetch(async (input) => {
    if (String(input).includes("registry")) requests += 1;
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  });
  return () => requests;
}

const manifestUrls = () => useDesktopSettingsStore.getState().desktopSettings.pluginManifestUrls;
const text = () => document.body.textContent ?? "";

function renderDialog() {
  return render(
    createElement(ManagePluginsDialog, {
      open: true,
      onOpenChange: () => {},
      mapControllerRef: { current: null },
    }),
  );
}

describe("ManagePluginsDialog", () => {
  it("lists registry plugins and filters them by search", async () => {
    registry({ status: 200, body: REGISTRY });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("Test Tides")));
    assert.ok(text().includes("Test Heatmap"));
    assert.ok(text().includes("Density surfaces from points"));
    fireEvent.change(screen.getByRole("textbox", { name: "Search plugins" }), {
      target: { value: "tide" },
    });
    assert.ok(text().includes("Test Tides"));
    assert.ok(!text().includes("Test Heatmap"));
  });

  it("installs a plugin by adding its manifest URL, then uninstalls after confirmation", async () => {
    registry({ status: 200, body: REGISTRY });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("Test Heatmap")));
    fireEvent.click(screen.getByRole("button", { name: "Install Test Heatmap" }));
    assert.deepEqual(manifestUrls(), [HEATMAP_URL]);
    // Installed but not yet registered by the plugin manager.
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Uninstall Test Heatmap" })));
    assert.ok(text().includes("Installed (1)"));

    fireEvent.click(screen.getByRole("button", { name: "Uninstall Test Heatmap" }));
    assert.deepEqual(manifestUrls(), [HEATMAP_URL]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm uninstall Test Heatmap" }));
    assert.deepEqual(manifestUrls(), []);
  });

  it("splits the list into installed and not-installed sections", async () => {
    const state = useDesktopSettingsStore.getState();
    useDesktopSettingsStore.setState({
      desktopSettings: { ...state.desktopSettings, pluginManifestUrls: [TIDES_URL] },
    });
    registry({ status: 200, body: REGISTRY });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("Installed (1)")));
    assert.ok(text().includes("Not installed (1)"));
    fireEvent.click(screen.getByRole("button", { name: "Not installed (1)" }));
    assert.ok(text().includes("Test Heatmap"));
    assert.ok(!text().includes("Test Tides"));
    fireEvent.click(screen.getByRole("button", { name: "Installed (1)" }));
    assert.ok(text().includes("Test Tides"));
    assert.ok(!text().includes("Test Heatmap"));
  });

  it("shows a registry failure and reloads on Refresh", async () => {
    const requests = registry({ status: 503, body: {} });
    renderDialog();
    await waitFor(() => assert.ok(/HTTP 503/.test(text())));
    const before = requests();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => assert.ok(requests() > before));
  });

  it("adds a sideloaded manifest URL from Settings and rejects an insecure one", async () => {
    registry({ status: 200, body: { plugins: [] } });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("No plugins are listed in the registry.")));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const input = screen.getByRole("textbox", { name: "Plugin manifest URL" });
    fireEvent.change(input, { target: { value: "http://plugins.example.com/x/plugin.json" } });
    // The directory row has its own Add button; use the one beside this field.
    fireEvent.click(within(input.parentElement!).getByRole("button", { name: "Add" }));
    assert.ok(text().includes("Manifest URLs must use HTTPS"));
    assert.deepEqual(manifestUrls(), []);
    fireEvent.change(input, { target: { value: "https://plugins.example.com/x/plugin.json" } });
    fireEvent.keyDown(input, { key: "Enter" });
    assert.deepEqual(manifestUrls(), ["https://plugins.example.com/x/plugin.json"]);
    assert.ok(!text().includes("Manifest URLs must use HTTPS"));
  });

  it("flags incompatible pluginApiVersion separately from minGeoLibreVersion and disables install", async () => {
    registry({
      status: 200,
      body: {
        plugins: [
          {
            id: "future-api",
            name: "Future API Plugin",
            version: "2.0.0",
            manifestUrl: "https://plugins.example.com/future-api/plugin.json",
            minGeoLibreVersion: "0.0.0",
            pluginApiVersion: "^2.0.0",
            bundleSha256: HASH,
          },
          {
            id: "future-app",
            name: "Future App Plugin",
            version: "1.0.0",
            manifestUrl: "https://plugins.example.com/future-app/plugin.json",
            minGeoLibreVersion: "99.0.0",
            pluginApiVersion: "^1.0.0",
            bundleSha256: HASH,
          },
          {
            id: "compat-both",
            name: "Compatible Plugin",
            version: "1.0.0",
            manifestUrl: "https://plugins.example.com/compat/plugin.json",
            minGeoLibreVersion: "0.0.0",
            pluginApiVersion: "^1.0.0",
            bundleSha256: HASH,
          },
        ],
      },
    });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("Future API Plugin")));

    const futureApiInstall = screen.getByRole("button", { name: "Install Future API Plugin" });
    assert.equal(futureApiInstall.hasAttribute("disabled"), true);
    assert.ok(
      text().includes(
        `Plugin "Future API Plugin" requires plugin API ^2.0.0, but this GeoLibre host provides plugin API ${PLUGIN_API_VERSION}.`,
      ),
    );

    const futureAppInstall = screen.getByRole("button", { name: "Install Future App Plugin" });
    assert.equal(futureAppInstall.hasAttribute("disabled"), true);
    assert.ok(text().includes("requires GeoLibre 99.0.0+"));

    const compatInstall = screen.getByRole("button", { name: "Install Compatible Plugin" });
    assert.equal(compatInstall.hasAttribute("disabled"), false);
  });

  it("disables Install for an entry without a reviewed bundle hash when policy requires one, and says why", async () => {
    const { setDeploymentPolicy } = await import("../apps/geolibre-desktop/src/lib/deployment-env");
    setDeploymentPolicy({ version: 1, plugins: { requireBundleHash: true } });
    registry({
      status: 200,
      body: {
        plugins: [
          {
            id: "unpinned",
            name: "Unpinned Plugin",
            version: "1.0.0",
            manifestUrl: "https://plugins.example.com/unpinned/plugin.json",
          },
          {
            id: "pinned",
            name: "Pinned Plugin",
            version: "1.0.0",
            manifestUrl: "https://plugins.example.com/pinned/plugin.json",
            bundleSha256: HASH,
          },
        ],
      },
    });
    renderDialog();
    await waitFor(() => assert.ok(text().includes("Unpinned Plugin")));
    const unpinned = screen.getByRole("button", { name: "Install Unpinned Plugin" });
    assert.equal(unpinned.hasAttribute("disabled"), true);
    assert.ok(text().includes("No reviewed bundle hash in the registry"));
    fireEvent.click(unpinned);
    assert.deepEqual(manifestUrls(), []);
    const pinned = screen.getByRole("button", { name: "Install Pinned Plugin" });
    assert.equal(pinned.hasAttribute("disabled"), false);
    fireEvent.click(pinned);
    assert.deepEqual(manifestUrls(), ["https://plugins.example.com/pinned/plugin.json"]);
    setDeploymentPolicy(null);
  });

  it("shows trust and runtime badges for a loaded plugin and the predicted trust level before install", async () => {
    const { recordExternalPluginTrust, forgetExternalPluginTrust } =
      await import("../apps/geolibre-desktop/src/lib/external-plugins");
    const state = useDesktopSettingsStore.getState();
    useDesktopSettingsStore.setState({
      desktopSettings: { ...state.desktopSettings, pluginManifestUrls: [HEATMAP_URL] },
    });
    // What the loader records once the installed heatmap plugin imports from a
    // registry entry with a reviewed hash and a sandboxed manifest.
    recordExternalPluginTrust({
      pluginId: "test-heatmap",
      source: "registry",
      trust: "registry-reviewed",
      runtime: "worker",
      sandboxForced: false,
      permissions: ["mapRead", "ui"],
      hashPinned: true,
    });
    registry({ status: 200, body: REGISTRY });
    renderDialog();
    try {
      await waitFor(() => assert.ok(text().includes("Test Heatmap")));
      const runtimeBadges = document.querySelectorAll('[data-testid="plugin-runtime-badge"]');
      assert.equal(runtimeBadges.length, 1, "only the loaded plugin has a runtime badge");
      assert.equal(runtimeBadges[0].getAttribute("data-runtime"), "worker");
      assert.equal(runtimeBadges[0].textContent, "sandboxed (worker)");
      assert.match(runtimeBadges[0].getAttribute("title") ?? "", /Granted: mapRead, ui/);
      const trustBadges = document.querySelectorAll('[data-testid="plugin-trust-badge"]');
      assert.deepEqual(
        Array.from(trustBadges, (badge) => badge.textContent),
        ["registry-reviewed", "registry-reviewed"],
        "both entries carry a reviewed hash, so both show the registry-reviewed level",
      );
    } finally {
      // The record store is module-level; drop it so other cases start clean.
      forgetExternalPluginTrust("test-heatmap");
    }
  });
});
