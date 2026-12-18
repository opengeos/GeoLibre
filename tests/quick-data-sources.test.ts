import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { unregisterLoadedKmlSuperOverlays } from "../apps/geolibre-desktop/src/lib/file-io/loaded-layer";
import {
  isKmlSuperOverlayUrl,
  registerKmlSuperOverlay,
  unregisterKmlSuperOverlay,
  type KmlSuperOverlayTile,
} from "../apps/geolibre-desktop/src/lib/kml-super-overlay";
import { quickDataPickerExtensions } from "../apps/geolibre-desktop/src/lib/quick-data-picker";
import {
  classifyLocalFileLoadError,
  classifyQuickDataLocation,
  createQuickDataEntry,
  defaultQuickDataName,
  detectLocalFilePathInput,
  filterQuickDataEntries,
  isQuickDataLimitReached,
  isUncNetworkPath,
  MAX_QUICK_DATA_ENTRIES,
  normalizeQuickDataEntries,
  normalizeQuickDataFilePath,
  parseFileUrlToPath,
  QUICK_DATA_CHANGED_EVENT,
  QUICK_DATA_STORAGE_KEY,
  readQuickDataEntries,
  removeQuickDataEntry,
  resetQuickDataSessionFallbackForTests,
  stripSurroundingQuotes,
  syncQuickDataFromStorageEvent,
  tryUpsertQuickDataEntry,
  upsertQuickDataEntry,
  writeQuickDataEntries,
  type QuickDataEntry,
} from "../apps/geolibre-desktop/src/lib/quick-data-sources";

function installMockWindow(options?: { throwOnSet?: boolean }) {
  const storage = new Map<string, string>();
  const events: string[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (options?.throwOnSet) {
          throw new Error("QuotaExceededError");
        }
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      listeners.get(event.type)?.forEach((fn) => fn());
      return true;
    },
    addEventListener: (type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: mockWindow,
  });
  return { storage, events, mockWindow };
}

describe("quick-data-sources", () => {
  afterEach(() => {
    resetQuickDataSessionFallbackForTests();
    delete (globalThis as { window?: unknown }).window;
  });

  it("strips matching surrounding quotes and whitespace", () => {
    assert.equal(stripSurroundingQuotes('  "C:\\GIS\\roads.gpkg"  '), "C:\\GIS\\roads.gpkg");
    assert.equal(stripSurroundingQuotes("'/data/parcels.geojson'"), "/data/parcels.geojson");
    assert.equal(stripSurroundingQuotes('"/unmatched'), '"/unmatched');
    assert.equal(stripSurroundingQuotes("  /plain/path.tif  "), "/plain/path.tif");
  });

  it("detects raw UNC network share prefixes without flagging mounted drives", () => {
    assert.equal(isUncNetworkPath("\\\\fileserver\\gis\\parcels.geojson"), true);
    assert.equal(isUncNetworkPath("//fileserver/gis/parcels.geojson"), true);
    assert.equal(isUncNetworkPath("/\\fileserver\\gis\\parcels.geojson"), true);
    assert.equal(isUncNetworkPath("/mnt/nas/parcels.geojson"), false);
    assert.equal(isUncNetworkPath("/Volumes/gis/parcels.geojson"), false);
    assert.equal(isUncNetworkPath("Z:\\GIS\\parcels.geojson"), false);
  });

  it("converts file:// URIs including file://C:/... drive paths without treating them as UNC", () => {
    assert.equal(
      parseFileUrlToPath("file:///Users/alice/My%20Data/parcels.geojson"),
      "/Users/alice/My Data/parcels.geojson",
    );
    assert.equal(parseFileUrlToPath("file://localhost/var/gis/roads.gpkg"), "/var/gis/roads.gpkg");
    assert.equal(
      parseFileUrlToPath("file:///C:/GIS/My%20Layers/dem.tif"),
      "C:/GIS/My Layers/dem.tif",
    );
    assert.equal(parseFileUrlToPath("file://C:/data/roads.tif"), "C:/data/roads.tif");
    assert.equal(
      parseFileUrlToPath("file://C:/My%20Data/roads.geojson"),
      "C:/My Data/roads.geojson",
    );
    assert.equal(
      parseFileUrlToPath("file://fileserver/gis/shared%20data/roads.geojson"),
      "\\\\fileserver\\gis\\shared data\\roads.geojson",
    );
    assert.equal(parseFileUrlToPath("file:///data/folder/"), null);
    assert.equal(parseFileUrlToPath("file://"), null);
    assert.equal(parseFileUrlToPath("file:relative/file.geojson"), null);
    assert.equal(parseFileUrlToPath("https://example.com/a.geojson"), null);
  });

  it("normalizes POSIX, Windows drive, mounted-share, quoted, and file:// paths while rejecting UNC and unsafe paths", () => {
    assert.equal(normalizeQuickDataFilePath("/data/parcels.geojson"), "/data/parcels.geojson");
    assert.equal(
      normalizeQuickDataFilePath("/mnt/nas/parcels.geojson"),
      "/mnt/nas/parcels.geojson",
    );
    assert.equal(normalizeQuickDataFilePath('"C:\\GIS\\roads.gpkg"'), "C:\\GIS\\roads.gpkg");
    assert.equal(
      normalizeQuickDataFilePath("Z:\\team\\counties.parquet"),
      "Z:\\team\\counties.parquet",
    );
    assert.equal(normalizeQuickDataFilePath("file:///home/user/dem.tif"), "/home/user/dem.tif");
    assert.equal(normalizeQuickDataFilePath("file://C:/data/roads.tif"), "C:/data/roads.tif");

    // Reject raw UNC, relative, directory-only, traversal, control-char, and bare-root paths.
    assert.equal(normalizeQuickDataFilePath("\\\\fileserver\\gis\\counties.parquet"), null);
    assert.equal(normalizeQuickDataFilePath("//fileserver/gis/counties.parquet"), null);
    assert.equal(normalizeQuickDataFilePath("file://fileserver/gis/counties.parquet"), null);
    assert.equal(normalizeQuickDataFilePath("data/parcels.geojson"), null);
    assert.equal(normalizeQuickDataFilePath("./parcels.geojson"), null);
    assert.equal(normalizeQuickDataFilePath("/data/folder/"), null);
    assert.equal(normalizeQuickDataFilePath("C:\\"), null);
    assert.equal(normalizeQuickDataFilePath("/data/../secret.json"), null);
    assert.equal(normalizeQuickDataFilePath("file:///data/%2e%2e/secret.json"), null);
    assert.equal(normalizeQuickDataFilePath("/data/bad\u0000name.geojson"), null);
  });

  it("classifies valid URLs and local/mounted paths, and rejects raw UNC and MAS loose shapefiles", () => {
    assert.deepEqual(classifyQuickDataLocation("https://data.example.com/buildings.pmtiles"), {
      ok: true,
      type: "url",
      location: "https://data.example.com/buildings.pmtiles",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/parcels.geojson"), {
      ok: true,
      type: "file",
      location: "/data/parcels.geojson",
    });
    assert.deepEqual(classifyQuickDataLocation("Z:\\GIS\\elevation.tif"), {
      ok: true,
      type: "file",
      location: "Z:\\GIS\\elevation.tif",
    });
    assert.deepEqual(classifyQuickDataLocation("file://C:/data/roads.tif"), {
      ok: true,
      type: "file",
      location: "C:/data/roads.tif",
    });

    // Direct UNC network paths are explicitly blocked with a clear validation code.
    assert.deepEqual(classifyQuickDataLocation("\\\\fileserver\\gis\\roads.gpkg"), {
      ok: false,
      error: "uncPathBlocked",
    });
    assert.deepEqual(classifyQuickDataLocation("//fileserver/gis/roads.gpkg"), {
      ok: false,
      error: "uncPathBlocked",
    });
    assert.deepEqual(classifyQuickDataLocation("file://fileserver/gis/roads.geojson"), {
      ok: false,
      error: "uncPathBlocked",
    });

    // MAS build rejects loose multi-file datasets (.shp, .tab) while accepting zipped archives (.zip).
    assert.deepEqual(classifyQuickDataLocation("/data/roads.shp", { masBuild: false }), {
      ok: true,
      type: "file",
      location: "/data/roads.shp",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/roads.tab", { masBuild: false }), {
      ok: true,
      type: "file",
      location: "/data/roads.tab",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/roads.shp", { masBuild: true }), {
      ok: false,
      error: "masMultiFileDataset",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/roads.tab", { masBuild: true }), {
      ok: false,
      error: "masMultiFileDataset",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/roads.zip", { masBuild: true }), {
      ok: true,
      type: "file",
      location: "/data/roads.zip",
    });
    assert.equal(quickDataPickerExtensions(false).includes("shp"), true);
    assert.equal(quickDataPickerExtensions(false).includes("tab"), true);
    assert.equal(quickDataPickerExtensions(true).includes("shp"), false);
    assert.equal(quickDataPickerExtensions(true).includes("tab"), false);
    assert.equal(quickDataPickerExtensions(true).includes("zip"), true);

    // Reject URLs containing embedded credentials so secrets are never persisted in localStorage.
    assert.deepEqual(classifyQuickDataLocation("https://alice:secret@gis.example.gov/wms"), {
      ok: false,
      error: "urlCredentialsNotAllowed",
    });
    assert.deepEqual(
      classifyQuickDataLocation(
        "https://gis.example.gov/arcgis/rest/services/Roads/FeatureServer/0?token=secret123",
      ),
      { ok: false, error: "urlCredentialsNotAllowed" },
    );
    assert.deepEqual(
      classifyQuickDataLocation("https://tile.googleapis.com/v1/3dtiles/root.json?key=abc"),
      { ok: false, error: "urlCredentialsNotAllowed" },
    );

    assert.deepEqual(classifyQuickDataLocation("   "), { ok: false, error: "empty" });
    assert.deepEqual(classifyQuickDataLocation("/data/../etc/hosts.json"), {
      ok: false,
      error: "pathTraversal",
    });
    assert.deepEqual(classifyQuickDataLocation("file:///data/%2e%2e/secret.json"), {
      ok: false,
      error: "pathTraversal",
    });
    assert.deepEqual(classifyQuickDataLocation("/data/notes.txt"), {
      ok: false,
      error: "unsupportedFileType",
    });
    assert.deepEqual(classifyQuickDataLocation("file:///data/notes.pdf"), {
      ok: false,
      error: "unsupportedFileType",
    });
    assert.deepEqual(classifyQuickDataLocation("relative/path.geojson"), {
      ok: false,
      error: "invalidLocation",
    });
    assert.deepEqual(classifyQuickDataLocation("javascript:alert(1)"), {
      ok: false,
      error: "invalidLocation",
    });
    assert.deepEqual(classifyQuickDataLocation("file://"), {
      ok: false,
      error: "invalidLocation",
    });
  });

  it("detects pasted local paths, blocked UNC paths, and MAS loose shapefiles without false positives", () => {
    assert.equal(detectLocalFilePathInput("wms"), null);
    assert.equal(detectLocalFilePathInput("parcels"), null);
    assert.equal(detectLocalFilePathInput("https://data.example.com/roads.geojson"), null);

    assert.deepEqual(detectLocalFilePathInput("/data/counties.geojson"), {
      path: "/data/counties.geojson",
      fileName: "counties.geojson",
      kind: "vector",
      isNetworkPath: false,
      supported: true,
    });
    assert.deepEqual(detectLocalFilePathInput("file://C:/GIS/dem.tiff"), {
      path: "C:/GIS/dem.tiff",
      fileName: "dem.tiff",
      kind: "raster",
      isNetworkPath: false,
      supported: true,
    });
    assert.deepEqual(detectLocalFilePathInput("\\\\nas\\share\\roads.gpkg"), {
      path: "\\\\nas\\share\\roads.gpkg",
      fileName: "roads.gpkg",
      kind: "vector",
      isNetworkPath: true,
      supported: false,
      blockedReason: "uncPathBlocked",
    });
    assert.deepEqual(detectLocalFilePathInput("/data/roads.shp", { masBuild: true }), {
      path: "/data/roads.shp",
      fileName: "roads.shp",
      kind: "vector",
      isNetworkPath: false,
      supported: false,
      blockedReason: "masMultiFileDataset",
    });
    assert.deepEqual(detectLocalFilePathInput("/data/roads.tab", { masBuild: true }), {
      path: "/data/roads.tab",
      fileName: "roads.tab",
      kind: "vector",
      isNetworkPath: false,
      supported: false,
      blockedReason: "masMultiFileDataset",
    });
    assert.deepEqual(detectLocalFilePathInput("/data/readme.txt"), {
      path: "/data/readme.txt",
      fileName: "readme.txt",
      kind: "vector",
      isNetworkPath: false,
      supported: false,
      blockedReason: "unsupportedFileType",
    });
  });

  it("derives sensible default display names from file paths and URLs", () => {
    assert.equal(defaultQuickDataName("/data/us_counties.geojson", "file"), "us_counties");
    assert.equal(defaultQuickDataName("/data/buildings.geoparquet", "file"), "buildings");
    assert.equal(defaultQuickDataName("C:\\GIS\\dem_2025.tif", "file"), "dem_2025");
    assert.equal(defaultQuickDataName("/data/.geojson", "file"), ".geojson");

    assert.equal(
      defaultQuickDataName("https://data.example.com/city/buildings.pmtiles", "url"),
      "buildings",
    );
    assert.equal(
      defaultQuickDataName(
        "https://gis.example.gov/arcgis/rest/services/StateRoads/FeatureServer/0",
        "url",
      ),
      "StateRoads",
    );
    assert.equal(
      defaultQuickDataName("https://gis.example.gov/wms?service=WMS", "url"),
      "gis.example.gov",
    );
  });

  it("classifies local file load errors without letting path directory names hijack the reason", () => {
    assert.equal(
      classifyLocalFileLoadError(new Error("anything"), "/data/a.geojson", { isDesktop: false })
        .kind,
      "desktopOnly",
    );
    // Directory name contains "not found", but the actual error is permission/scope denial.
    assert.equal(
      classifyLocalFileLoadError(
        'Refusing to expose "/data/not found/dem.tif": path is not authorized or could not be resolved',
        "/data/not found/dem.tif",
        { isDesktop: true },
      ).kind,
      "permissionDenied",
    );
    // Directory name contains "permission denied", but the actual error is missing file.
    assert.equal(
      classifyLocalFileLoadError(
        'Could not read local file "/data/permission denied/missing.geojson": No such file or directory (os error 2)',
        "/data/permission denied/missing.geojson",
        { isDesktop: true },
      ).kind,
      "notFound",
    );
    assert.equal(
      classifyLocalFileLoadError(
        'Local raster file could not be found: "/data/dem.tif" (it may have been moved or deleted).',
        "/data/dem.tif",
        { isDesktop: true },
      ).kind,
      "notFound",
    );
    assert.equal(
      classifyLocalFileLoadError(
        'Refusing to read "\\\\srv\\share\\a.geojson": resolves to a network path',
        "\\\\srv\\share\\a.geojson",
        { isDesktop: true, isNetworkPath: true },
      ).kind,
      "networkPathBlocked",
    );
    assert.equal(
      classifyLocalFileLoadError(
        'Refusing to read "/data/dir.json": not a file',
        "/data/dir.json",
        {
          isDesktop: true,
        },
      ).kind,
      "notAFile",
    );
    assert.equal(
      classifyLocalFileLoadError(
        'Refusing to read "/data/bad.json": .json file is not valid GeoJSON or TopoJSON',
        "/data/bad.json",
        { isDesktop: true },
      ).kind,
      "unsupportedFormat",
    );
    assert.deepEqual(
      classifyLocalFileLoadError(new Error("Unexpected parse failure"), "/data/a.geojson", {
        isDesktop: true,
      }),
      { kind: "generic", detail: "Unexpected parse failure" },
    );
  });

  it("refuses silent eviction at MAX_QUICK_DATA_ENTRIES while still permitting edits", () => {
    const fullList: QuickDataEntry[] = Array.from({ length: MAX_QUICK_DATA_ENTRIES }, (_, idx) => ({
      id: `item-${idx}`,
      name: `Layer ${idx}`,
      type: "file",
      location: `/data/layer_${idx}.geojson`,
    }));

    assert.equal(isQuickDataLimitReached(fullList), true);
    assert.equal(isQuickDataLimitReached(fullList, "item-0"), false);

    const extra = createQuickDataEntry({
      id: "item-new",
      name: "New Layer",
      type: "file",
      location: "/data/new.geojson",
    });
    assert.deepEqual(tryUpsertQuickDataEntry(fullList, extra), {
      ok: false,
      error: "limitReached",
    });
    // Non-throwing helper also preserves all existing entries without eviction.
    const unchanged = upsertQuickDataEntry(fullList, extra);
    assert.equal(unchanged.length, MAX_QUICK_DATA_ENTRIES);
    assert.equal(unchanged[MAX_QUICK_DATA_ENTRIES - 1].id, `item-${MAX_QUICK_DATA_ENTRIES - 1}`);

    // Editing an existing entry at the limit updates it in place.
    const edited = createQuickDataEntry({
      id: "item-5",
      name: "Renamed Layer 5",
      type: "file",
      location: "/data/layer_5_v2.geojson",
    });
    const editResult = tryUpsertQuickDataEntry(fullList, edited);
    assert.equal(editResult.ok, true);
    if (editResult.ok) {
      assert.equal(editResult.entries.length, MAX_QUICK_DATA_ENTRIES);
      assert.equal(editResult.entries[5].name, "Renamed Layer 5");
    }
  });

  it("reconciles cross-window storage updates while session fallback is active and on recovery write", () => {
    let throwOnSet = true;
    const storage = new Map<string, string>();
    const events: string[] = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            if (throwOnSet) throw new Error("QuotaExceededError");
            storage.set(key, value);
          },
          removeItem: (key: string) => storage.delete(key),
        },
        dispatchEvent: (event: Event) => {
          events.push(event.type);
          return true;
        },
      },
    });

    const initial: QuickDataEntry = {
      id: "old",
      name: "Old Entry",
      type: "file",
      location: "/data/old.geojson",
    };
    storage.set(QUICK_DATA_STORAGE_KEY, JSON.stringify([initial]));

    // Window A removes "old" and adds "session-1" while storage write fails.
    const added = createQuickDataEntry({
      id: "session-1",
      name: "Session Parcels",
      type: "file",
      location: "/data/session.geojson",
    });
    assert.equal(writeQuickDataEntries([added]), false);
    assert.deepEqual(events, [QUICK_DATA_CHANGED_EVENT]);
    assert.deepEqual(readQuickDataEntries(), [added]);

    // Window B writes a new entry "other-win" to localStorage and triggers a storage event.
    const fromOtherWindow: QuickDataEntry = {
      id: "other-win",
      name: "Other Window",
      type: "file",
      location: "/data/other.geojson",
    };
    storage.set(QUICK_DATA_STORAGE_KEY, JSON.stringify([initial, fromOtherWindow]));

    const reconciled = syncQuickDataFromStorageEvent();
    // Keeps "session-1", adopts "other-win", and respects this session's removal of "old".
    assert.deepEqual(
      reconciled.map((e) => e.id),
      ["session-1", "other-win"],
    );

    // Once storage recovers, writing persists both entries without dropping Window B's entry.
    throwOnSet = false;
    assert.equal(writeQuickDataEntries(reconciled), true);
    assert.deepEqual(
      readQuickDataEntries().map((e) => e.id),
      ["session-1", "other-win"],
    );
  });

  it("preserves KML Super-Overlay archives still referenced by live layers during stale cleanup", async () => {
    const sampleTile: KmlSuperOverlayTile = {
      overlay: {
        href: "0/tile.png",
        coordinates: [
          [0, 1],
          [1, 1],
          [1, 0],
          [0, 0],
        ],
        bounds: [0, 0, 1, 1],
        opacity: 1,
        drawOrder: 1,
      },
      bytes: new Uint8Array([1, 2, 3]),
    };
    const live = await registerKmlSuperOverlay([sampleTile], { key: "/data/live-overlay.kmz" });
    const stale = await registerKmlSuperOverlay([sampleTile], { key: "/data/stale-overlay.kmz" });
    assert.equal(isKmlSuperOverlayUrl(live.url), true);
    assert.equal(isKmlSuperOverlayUrl(stale.url), true);

    try {
      unregisterLoadedKmlSuperOverlays(
        [
          {
            kind: "kml-super-overlay",
            name: "Live",
            path: "/data/live-overlay.kmz",
            url: live.url,
            bounds: live.bounds,
            minzoom: live.minzoom,
            maxzoom: live.maxzoom,
            tileSize: live.tileSize,
          },
          {
            kind: "kml-super-overlay",
            name: "Stale",
            path: "/data/stale-overlay.kmz",
            url: stale.url,
            bounds: stale.bounds,
            minzoom: stale.minzoom,
            maxzoom: stale.maxzoom,
            tileSize: stale.tileSize,
          },
        ],
        [{ source: { type: "raster", tiles: [live.url] } }],
      );

      // The archive referenced by a live layer must still be registered; the stale one was freed.
      assert.equal(unregisterKmlSuperOverlay(stale.url), false);
      assert.equal(unregisterKmlSuperOverlay(live.url), true);
    } finally {
      unregisterKmlSuperOverlay(live.url);
      unregisterKmlSuperOverlay(stale.url);
    }
  });

  it("normalizes, persists, updates in place, removes, and filters Quick Data entries", () => {
    const { storage, events } = installMockWindow();

    const fileEntry = createQuickDataEntry({
      id: "entry-1",
      name: "County Parcels",
      type: "file",
      location: "/data/parcels.geojson",
    });
    const urlEntry = createQuickDataEntry({
      id: "entry-2",
      name: "",
      type: "url",
      location: "https://data.example.com/buildings.pmtiles",
    });
    assert.equal(urlEntry.name, "buildings");

    let list: QuickDataEntry[] = [];
    list = upsertQuickDataEntry(list, fileEntry);
    list = upsertQuickDataEntry(list, urlEntry);
    assert.deepEqual(
      list.map((e) => e.id),
      ["entry-2", "entry-1"],
    );

    const renamed = createQuickDataEntry({
      id: "entry-1",
      name: "Updated Parcels",
      type: "file",
      location: "/data/parcels_v2.geojson",
    });
    list = upsertQuickDataEntry(list, renamed);
    assert.deepEqual(
      list.map((e) => ({ id: e.id, name: e.name })),
      [
        { id: "entry-2", name: "buildings" },
        { id: "entry-1", name: "Updated Parcels" },
      ],
    );

    assert.equal(writeQuickDataEntries(list), true);
    assert.deepEqual(events, [QUICK_DATA_CHANGED_EVENT]);
    assert.deepEqual(readQuickDataEntries(), list);

    assert.deepEqual(
      filterQuickDataEntries(list, "parcels_v2").map((e) => e.id),
      ["entry-1"],
    );
    assert.deepEqual(
      filterQuickDataEntries(list, "BUILDINGS").map((e) => e.id),
      ["entry-2"],
    );

    const remaining = removeQuickDataEntry(list, "entry-1");
    assert.deepEqual(
      remaining.map((e) => e.id),
      ["entry-2"],
    );

    storage.set(QUICK_DATA_STORAGE_KEY, "{not valid json");
    assert.deepEqual(readQuickDataEntries(), []);

    const raw = [
      null,
      { id: "bad", type: "file", location: "/data/../escape.geojson", name: "Bad" },
      { id: "unc", type: "file", location: "\\\\server\\share\\a.geojson", name: "UNC" },
      { id: "mismatch", type: "url", location: "/data/local.geojson", name: "Mismatch" },
      { id: "dup", type: "file", location: "/data/a.geojson", name: "First" },
      { id: "dup", type: "file", location: "/data/b.geojson", name: "Second" },
    ];
    const normalized = normalizeQuickDataEntries(raw);
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].id, "dup");
    assert.notEqual(normalized[1].id, "dup");
  });
});
