import "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { MapEngine } from "@geolibre/map";

const { getPluginManager, installPluginArchive } =
  await import("../apps/geolibre-desktop/src/hooks/usePlugins");

const SOURCE = "/downloads/tides.zip";
const INSTALLED = "/app-data/plugins/tides.zip";
const MANIFEST = { id: "tides", name: "Tides", version: "1.0.0", entry: "index.js" };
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

describe("installing a plugin zip on desktop", () => {
  const { warn, info } = console;
  beforeEach(() => {
    console.warn = () => {};
    console.info = () => {};
  });
  afterEach(() => {
    Object.assign(console, { warn, info });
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

  it("does not report a plugin that failed to load as installed", async () => {
    const installs = fakeDesktop(MANIFEST, "throw new Error('broken entry')");
    await assert.rejects(
      installPluginArchive(SOURCE, mapControllerRef),
      /“tides” was installed but could not be loaded\. ./,
    );
    assert.deepEqual(installs, [{ sourcePath: SOURCE }]);
    assert.equal(
      getPluginManager()
        .list()
        .some(({ id }) => id === "tides"),
      false,
    );
  });
});
