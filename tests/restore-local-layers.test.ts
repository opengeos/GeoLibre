import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";
import initSqlJs from "sql.js";
import {
  createEmptyProject,
  getHistoryCoalesceMs,
  setHistoryCoalesceMs,
  undo,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import { restoreLocalFileLayers } from "../apps/geolibre-desktop/src/lib/restore-local-layers";
import { geojsonLayer } from "./helpers/layer-fixtures";

const sqliteWasm = createRequire(import.meta.url).resolve("sql.js/dist/sql-wasm.wasm");
// Vite answers this import with the URL it serves the file under. Node reads it from its path.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === "sql.js/dist/sql-wasm.wasm?url"
      ? {
          url: `data:text/javascript,export default ${encodeURIComponent(JSON.stringify(sqliteWasm))}`,
          shortCircuit: true,
        }
      : nextResolve(specifier, context),
});

/** The files on disk, by the path a project names them with. */
const files = new Map<string, Uint8Array>();
const originalWindow = (globalThis as { window?: unknown }).window;
const originalCoalesceMs = getHistoryCoalesceMs();

after(() => {
  setHistoryCoalesceMs(originalCoalesceMs);
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
});

before(async () => {
  const street = {
    type: "Feature",
    properties: { name: "Main Street" },
    geometry: { type: "Point", coordinates: [11, 41] },
  };
  const roads = JSON.stringify({ type: "FeatureCollection", features: [street] });
  files.set("/data/roads.geojson", new TextEncoder().encode(roads));

  const { Database } = await initSqlJs({ locateFile: () => sqliteWasm });
  const db = new Database();
  db.run(`
    CREATE TABLE gpkg_contents (table_name TEXT, data_type TEXT);
    INSERT INTO gpkg_contents VALUES ('species', 'attributes');
    CREATE TABLE species (name TEXT);
    INSERT INTO species VALUES ('Oak');
  `);
  files.set("/data/species.gpkg", db.export());
  db.close();

  // The desktop shell, as far as reading a file goes.
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, { path }: { path: string }) => {
        const bytes = files.get(path);
        if (!bytes) throw new Error(`There is no file "${path}".`);
        return command === "plugin:fs|stat" ? { size: bytes.length } : bytes;
      },
    },
  };
  setHistoryCoalesceMs(0);
});

/** A layer as a project saves it: with the path of its file, and without its features. */
function savedLayer(id: string, sourcePath: string, metadata = {}): GeoLibreLayer {
  return geojsonLayer({
    id,
    sourcePath,
    geojson: undefined,
    metadata: { localFileReloadable: true, ...metadata },
  });
}

describe("restoreLocalFileLayers", () => {
  beforeEach(() => {
    const layers = [
      savedLayer("roads", "/data/roads.geojson"),
      savedLayer("species", "/data/species.gpkg", { attributeTable: true, sourceLayer: "species" }),
    ];
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers });
  });

  /** The names in each layer's first row. */
  const firstNames = () =>
    useAppStore.getState().layers.map((layer) => layer.geojson?.features[0]?.properties?.name);

  it("records no undo step and leaves the project unchanged", async () => {
    await restoreLocalFileLayers();
    assert.deepEqual(firstNames(), ["Main Street", "Oak"]);
    assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("keeps the features when an edit made while the files are read is undone", async () => {
    const restoring = restoreLocalFileLayers();
    useAppStore.getState().setLayerVisibility("roads", false);
    await restoring;
    assert.equal(useAppStore.getState().isDirty, true);
    undo();
    assert.equal(useAppStore.getState().layers[0].visible, true);
    assert.deepEqual(firstNames(), ["Main Street", "Oak"]);
  });
});
