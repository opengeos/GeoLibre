import { fireEvent, mockFetch, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import type { MapEngine } from "@geolibre/map";

const { getPluginManager, installPluginArchive } =
  await import("../apps/geolibre-desktop/src/hooks/usePlugins");

const { ManagePluginsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/ManagePluginsDialog");

const SOURCE = "/downloads/tides.zip";
// The Rust side replaces characters that a file name cannot have.
const INSTALLED = "/app-data/plugins/my_tides.zip";
const MANIFEST = { id: "my/tides", name: "Tides", version: "1.0.0", entry: "index.js" };
const mapControllerRef = { current: null as MapEngine | null };

/**
 * Stands in for the Rust side, which passes on the fields it does not check.
 * The installed copy is the only plugin the scan finds.
 */
function fakeDesktop(manifest: object, entrySource: string) {
  const installs: unknown[] = [];
  (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (command: string, args: unknown) => {
      if (command === "read_external_plugin_archive_manifest") return manifest;
      if (command === "install_external_plugin_archive") {
        installs.push(args);
        return MANIFEST.id;
      }
      if (command === "plugin:dialog|open") return SOURCE;
      if (command === "list_installed_plugin_archives") {
        const { id, name, version } = MANIFEST;
        return installs.length ? [{ id, name, version, archiveName: INSTALLED }] : [];
      }
      if (command === "load_external_plugin_bundles") {
        const bundles = installs.length
          ? [{ archiveName: INSTALLED, manifest, entrySource, styleSource: null }]
          : [];
        return { pluginsDirectories: ["/app-data/plugins"], bundles, errors: [] };
      }
      return null;
    },
  };
  return installs;
}

const isLoaded = () =>
  getPluginManager()
    .list()
    .some(({ id }) => id === MANIFEST.id);

describe("installing a plugin zip on desktop", () => {
  const { warn, info } = console;
  const { Blob } = globalThis;
  const { createObjectURL, revokeObjectURL } = URL;
  beforeEach(() => {
    // Node imports a data URL, but not a blob one.
    class SourceBlob {
      readonly source: string;
      constructor(parts: string[]) {
        this.source = parts.join("");
      }
    }
    globalThis.Blob = SourceBlob as unknown as typeof Blob;
    URL.createObjectURL = (blob) =>
      `data:text/javascript;base64,${Buffer.from((blob as unknown as SourceBlob).source).toString("base64")}`;
    URL.revokeObjectURL = () => {};
    console.warn = () => {};
    console.info = () => {};
  });
  afterEach(() => {
    Object.assign(console, { warn, info });
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    globalThis.Blob = Blob;
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  for (const [field, value] of [
    ["assistant", { description: "" }],
    ["engines", ["not-an-engine"]],
  ] as const) {
    it(`refuses a manifest with an invalid ${field} before anything is copied`, async () => {
      const installs = fakeDesktop({ ...MANIFEST, [field]: value }, "");
      await assert.rejects(installPluginArchive(SOURCE, mapControllerRef), /manifest is invalid/);
      assert.deepEqual(installs, []);
    });
  }

  it("says why a plugin that was installed did not load", async () => {
    const installs = fakeDesktop(MANIFEST, "throw new Error('broken entry')");
    await assert.rejects(
      installPluginArchive(SOURCE, mapControllerRef),
      /“my\/tides” was installed but could not be loaded\. broken entry/,
    );
    assert.deepEqual(installs, [{ sourcePath: SOURCE }]);
    assert.equal(isLoaded(), false);
  });

  it("lists a plugin that did not load, so that it can be removed", async () => {
    fakeDesktop(MANIFEST, "throw new Error('broken entry')");
    mockFetch(async () => new Response(JSON.stringify({ plugins: [] })));
    render(
      createElement(ManagePluginsDialog, { open: true, onOpenChange: () => {}, mapControllerRef }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: /zip/i }));
    const text = () => document.body.textContent ?? "";
    await waitFor(() => assert.match(text(), /could not be loaded\. broken entry/));
    await waitFor(() => assert.ok(screen.getByRole("button", { name: /Uninstall.*tides/i })));
  });

  it("installs one that loads", async () => {
    fakeDesktop(
      MANIFEST,
      `export default { ...${JSON.stringify(MANIFEST)}, activate() {}, deactivate() {} };`,
    );
    assert.equal(await installPluginArchive(SOURCE, mapControllerRef), MANIFEST.id);
    assert.equal(isLoaded(), true);
  });
});
