import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  classifyLocalFileLoadError,
  classifyQuickDataLocation,
  createQuickDataEntry,
  defaultQuickDataName,
  detectLocalFilePathInput,
  filterQuickDataEntries,
  isUncNetworkPath,
  MAX_QUICK_DATA_ENTRIES,
  normalizeQuickDataEntries,
  normalizeQuickDataFilePath,
  parseFileUrlToPath,
  QUICK_DATA_CHANGED_EVENT,
  QUICK_DATA_STORAGE_KEY,
  readQuickDataEntries,
  removeQuickDataEntry,
  stripSurroundingQuotes,
  upsertQuickDataEntry,
  writeQuickDataEntries,
  type QuickDataEntry,
} from "../apps/geolibre-desktop/src/lib/quick-data-sources";

function installMockWindow() {
  const storage = new Map<string, string>();
  const events: string[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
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
    delete (globalThis as { window?: unknown }).window;
  });

  it("strips matching surrounding quotes and whitespace", () => {
    assert.equal(stripSurroundingQuotes('  "C:\\GIS\\roads.gpkg"  '), "C:\\GIS\\roads.gpkg");
    assert.equal(stripSurroundingQuotes("'/data/parcels.geojson'"), "/data/parcels.geojson");
    assert.equal(stripSurroundingQuotes('"/unmatched'), '"/unmatched');
    assert.equal(stripSurroundingQuotes("  /plain/path.tif  "), "/plain/path.tif");
  });

  it("detects UNC network share paths", () => {
    assert.equal(isUncNetworkPath("\\\\fileserver\\gis\\parcels.geojson"), true);
    assert.equal(isUncNetworkPath("//fileserver/gis/parcels.geojson"), true);
    assert.equal(isUncNetworkPath("/mnt/nas/parcels.geojson"), false);
    assert.equal(isUncNetworkPath("C:\\GIS\\parcels.geojson"), false);
    assert.equal(isUncNetworkPath("\\\\onlyhost"), false);
  });

  it("converts file:// URIs for POSIX, Windows drives, localhost, and UNC network shares", () => {
    assert.equal(
      parseFileUrlToPath("file:///Users/alice/My%20Data/parcels.geojson"),
      "/Users/alice/My Data/parcels.geojson",
    );
    assert.equal(parseFileUrlToPath("file://localhost/var/gis/roads.gpkg"), "/var/gis/roads.gpkg");
    assert.equal(
      parseFileUrlToPath("file:///C:/GIS/My%20Layers/dem.tif"),
      "C:/GIS/My Layers/dem.tif",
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

  it("normalizes POSIX, Windows drive, UNC, quoted, and file:// paths while rejecting unsafe paths", () => {
    assert.equal(normalizeQuickDataFilePath("/data/parcels.geojson"), "/data/parcels.geojson");
    assert.equal(normalizeQuickDataFilePath('"C:\\GIS\\roads.gpkg"'), "C:\\GIS\\roads.gpkg");
    assert.equal(
      normalizeQuickDataFilePath("\\\\fileserver\\gis\\counties.parquet"),
      "\\\\fileserver\\gis\\counties.parquet",
    );
    assert.equal(
      normalizeQuickDataFilePath("//fileserver/gis/counties.parquet"),
      "//fileserver/gis/counties.parquet",
    );
    assert.equal(normalizeQuickDataFilePath("file:///home/user/dem.tif"), "/home/user/dem.tif");
    // Reject relative, directory-only, traversal, control-char, and bare-root paths.
    assert.equal(normalizeQuickDataFilePath("data/parcels.geojson"), null);
    assert.equal(normalizeQuickDataFilePath("./parcels.geojson"), null);
    assert.equal(normalizeQuickDataFilePath("/data/folder/"), null);
    assert.equal(normalizeQuickDataFilePath("C:\\"), null);
    assert.equal(normalizeQuickDataFilePath("\\\\fileserver\\share"), null);
    assert.equal(normalizeQuickDataFilePath("/data/../secret.json"), null);
    assert.equal(normalizeQuickDataFilePath("file:///data/%2e%2e/secret.json"), null);
    assert.equal(normalizeQuickDataFilePath("/data/bad\u0000name.geojson"), null);
  });

  it("classifies valid URLs, local files, network files, and specific validation errors", () => {
    assert.deepEqual(classifyQuickDataLocation("https://data.example.com/buildings.pmtiles"), {
      ok: true,
      type: "url",
      location: "https://data.example.com/buildings.pmtiles",
      isNetworkPath: false,
    });
    assert.deepEqual(classifyQuickDataLocation("/data/parcels.geojson"), {
      ok: true,
      type: "file",
      location: "/data/parcels.geojson",
      isNetworkPath: false,
    });
    assert.deepEqual(classifyQuickDataLocation("C:\\GIS\\elevation.tif"), {
      ok: true,
      type: "file",
      location: "C:\\GIS\\elevation.tif",
      isNetworkPath: false,
    });
    assert.deepEqual(classifyQuickDataLocation("\\\\fileserver\\gis\\roads.gpkg"), {
      ok: true,
      type: "file",
      location: "\\\\fileserver\\gis\\roads.gpkg",
      isNetworkPath: true,
    });
    assert.deepEqual(classifyQuickDataLocation("file://fileserver/gis/roads.geojson"), {
      ok: true,
      type: "file",
      location: "\\\\fileserver\\gis\\roads.geojson",
      isNetworkPath: true,
    });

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

  it("detects pasted local and network file paths without false positives on search text or URLs", () => {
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
    assert.deepEqual(detectLocalFilePathInput("C:\\GIS\\dem.tiff"), {
      path: "C:\\GIS\\dem.tiff",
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
      supported: true,
    });
    assert.deepEqual(detectLocalFilePathInput("/data/readme.txt"), {
      path: "/data/readme.txt",
      fileName: "readme.txt",
      kind: "vector",
      isNetworkPath: false,
      supported: false,
    });
  });

  it("derives sensible default display names from file paths and URLs", () => {
    assert.equal(defaultQuickDataName("/data/us_counties.geojson", "file"), "us_counties");
    assert.equal(defaultQuickDataName("/data/buildings.geoparquet", "file"), "buildings");
    assert.equal(defaultQuickDataName("C:\\GIS\\dem_2025.tif", "file"), "dem_2025");
    assert.equal(defaultQuickDataName("\\\\srv\\share\\roads.gpkg", "file"), "roads");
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

  it("classifies local file load errors clearly across runtime and filesystem failures", () => {
    assert.equal(
      classifyLocalFileLoadError(new Error("anything"), "/data/a.geojson", { isDesktop: false })
        .kind,
      "desktopOnly",
    );
    assert.equal(
      classifyLocalFileLoadError(
        "Could not read local file: No such file or directory (os error 2)",
        "/data/missing.geojson",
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
        "path not allowed on the configured scope",
        "\\\\srv\\share\\a.geojson",
        { isDesktop: true, isNetworkPath: true },
      ).kind,
      "networkPathBlocked",
    );
    assert.equal(
      classifyLocalFileLoadError(
        'Refusing to expose "/data/dem.tif": path is not authorized or could not be resolved',
        "/data/dem.tif",
        { isDesktop: true },
      ).kind,
      "permissionDenied",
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

    // Editing an existing entry preserves its position in the list.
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

    // Filtering matches by name or location (case-insensitive).
    assert.deepEqual(
      filterQuickDataEntries(list, "parcels_v2").map((e) => e.id),
      ["entry-1"],
    );
    assert.deepEqual(
      filterQuickDataEntries(list, "BUILDINGS").map((e) => e.id),
      ["entry-2"],
    );

    // Removing deletes cleanly.
    const remaining = removeQuickDataEntry(list, "entry-1");
    assert.deepEqual(
      remaining.map((e) => e.id),
      ["entry-2"],
    );

    // Corrupt storage falls back to empty list without throwing.
    storage.set(QUICK_DATA_STORAGE_KEY, "{not valid json");
    assert.deepEqual(readQuickDataEntries(), []);

    // Normalization drops invalid records, deduplicates ids, and caps at MAX_QUICK_DATA_ENTRIES.
    const raw = [
      null,
      { id: "bad", type: "file", location: "/data/../escape.geojson", name: "Bad" },
      { id: "mismatch", type: "url", location: "/data/local.geojson", name: "Mismatch" },
      { id: "dup", type: "file", location: "/data/a.geojson", name: "First" },
      { id: "dup", type: "file", location: "/data/b.geojson", name: "Second" },
    ];
    const normalized = normalizeQuickDataEntries(raw);
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].id, "dup");
    assert.notEqual(normalized[1].id, "dup");

    const overflow = Array.from({ length: MAX_QUICK_DATA_ENTRIES + 10 }, (_, idx) => ({
      id: `item-${idx}`,
      type: "file",
      location: `/data/layer_${idx}.geojson`,
      name: `Layer ${idx}`,
    }));
    assert.equal(normalizeQuickDataEntries(overflow).length, MAX_QUICK_DATA_ENTRIES);
  });
});
