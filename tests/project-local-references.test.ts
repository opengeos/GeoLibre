import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptyProject, serializeProject, type GeoLibreLayer } from "@geolibre/core";
import {
  buildProjectLocalReferences,
  injectProjectLocalReferences,
  joinRelativePath,
  readProjectLocalReferences,
  relativePathBetween,
  relocationCandidates,
  resolveProjectLocalReferences,
  rewriteLayerLocalPaths,
  setPendingLocalRelocation,
  takePendingLocalRelocation,
  type PathExists,
} from "../apps/geolibre-desktop/src/lib/file-io/project-local-references";
import { matchMissingFilesInFolder } from "../apps/geolibre-desktop/src/lib/file-io/relocate-local-files";

function layer(partial: Partial<GeoLibreLayer> & { id: string }): GeoLibreLayer {
  return {
    name: partial.id,
    type: "geojson",
    source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
    visible: true,
    opacity: 1,
    style: {},
    metadata: {},
    ...partial,
  } as GeoLibreLayer;
}

const existsIn =
  (present: readonly string[], unknown: readonly string[] = []): PathExists =>
  async (path) =>
    unknown.includes(path) ? undefined : present.includes(path);

describe("relative project references", () => {
  it("computes relative paths on POSIX and Windows and refuses other drives", () => {
    assert.equal(
      relativePathBetween("/gis/site", "/gis/site/data/roads.geojson"),
      "data/roads.geojson",
    );
    assert.equal(relativePathBetween("/gis/site", "/gis/shared/dem.tif"), "../shared/dem.tif");
    assert.equal(relativePathBetween("/gis/site", "/gis/site"), null);
    assert.equal(
      relativePathBetween("C:\\GIS\\Site", "c:/gis/site/Data/roads.geojson"),
      "Data/roads.geojson",
    );
    assert.equal(relativePathBetween("C:\\GIS\\Site", "D:\\other\\x.tif"), null);
    assert.equal(relativePathBetween("/gis/site", "C:/x.tif"), null);
  });

  it("joins relative paths without climbing past the root", () => {
    assert.equal(
      joinRelativePath("/new/place", "data/roads.geojson"),
      "/new/place/data/roads.geojson",
    );
    assert.equal(joinRelativePath("/new/place", "../shared/dem.tif"), "/new/shared/dem.tif");
    assert.equal(joinRelativePath("/a", "../../../x"), "/x");
    assert.equal(joinRelativePath("C:/new/place", "../dem.tif"), "C:/new/dem.tif");
    assert.equal(joinRelativePath("C:/", "../../x"), "C:/x");
  });

  it("writes the block into a serialized project and reads it back", () => {
    const project = createEmptyProject();
    project.name = "Site";
    const text = serializeProject(project);
    const references = buildProjectLocalReferences(
      [
        "/gis/site/data/roads.geojson",
        "/gis/site/data/roads.geojson",
        "/gis/shared/dem.tif",
        "D:/x.tif",
      ],
      "/gis/site/site.geolibre.json",
    );
    assert.ok(references);
    assert.deepEqual(references.entries, [
      { path: "/gis/site/data/roads.geojson", relative: "data/roads.geojson" },
      { path: "/gis/shared/dem.tif", relative: "../shared/dem.tif" },
    ]);
    const injected = injectProjectLocalReferences(text, references);
    const parsed = JSON.parse(injected) as Record<string, unknown>;
    assert.equal(parsed.name, "Site");
    assert.deepEqual(parsed.localReferences, references);
    assert.deepEqual(readProjectLocalReferences(injected), references);
    // Documents without the block cost nothing and read as null.
    assert.equal(readProjectLocalReferences(text), null);
    assert.equal(injectProjectLocalReferences(text, null), text);
    // Indentation follows the document.
    assert.match(injected, /\n  "localReferences": \{\n    "version": 1,/);
  });

  it("ignores malformed blocks", () => {
    assert.equal(
      readProjectLocalReferences('{"localReferences": {"version": 2, "entries": []}}'),
      null,
    );
    assert.equal(
      readProjectLocalReferences(
        '{"localReferences": {"version": 1, "entries": [{"path": "/a", "relative": "/abs"}]}}',
      ),
      null,
    );
    assert.equal(readProjectLocalReferences('{"localReferences": nope'), null);
  });

  it("rewrites plain paths and local protocol URLs in a layer", () => {
    const mapping = new Map([
      ["/old/data/tiles.mbtiles", "/new/data/tiles.mbtiles"],
      ["/old/data/dem.tif", "/new/data/dem.tif"],
    ]);
    const original = layer({
      id: "tiles",
      type: "raster",
      sourcePath: "/old/data/tiles.mbtiles",
      source: {
        type: "raster",
        tiles: [
          `geolibre-mbtiles://localhost/{z}/{x}/{y}?path=${encodeURIComponent("/old/data/tiles.mbtiles")}`,
        ],
        url: "local-cog:///old/data/dem.tif",
      } as GeoLibreLayer["source"],
      metadata: {
        mbtilesPath: "/old/data/tiles.mbtiles",
        cogUrl: "local-cog:///old/data/dem.tif",
        keep: 1,
      },
    });
    const rewritten = rewriteLayerLocalPaths(original, mapping);
    assert.notEqual(rewritten, original);
    assert.equal(rewritten.sourcePath, "/new/data/tiles.mbtiles");
    assert.deepEqual((rewritten.source as { tiles: string[] }).tiles, [
      `geolibre-mbtiles://localhost/{z}/{x}/{y}?path=${encodeURIComponent("/new/data/tiles.mbtiles")}`,
    ]);
    assert.equal((rewritten.source as { url: string }).url, "local-cog:///new/data/dem.tif");
    assert.equal(rewritten.metadata.mbtilesPath, "/new/data/tiles.mbtiles");
    assert.equal(rewritten.metadata.cogUrl, "local-cog:///new/data/dem.tif");
    assert.equal(rewritten.metadata.keep, 1);
    // Untouched layers come back as the same object.
    const unrelated = layer({ id: "u", sourcePath: "/elsewhere/a.geojson" });
    assert.equal(rewriteLayerLocalPaths(unrelated, mapping), unrelated);
  });

  it("follows a moved project folder and reports files found nowhere", async () => {
    const project = createEmptyProject();
    project.layers = [
      layer({
        id: "roads",
        sourcePath: "/old/site/data/roads.geojson",
        metadata: { localFileReloadable: true },
      }),
      layer({ id: "dem", sourcePath: "/old/shared/dem.tif" }),
      layer({ id: "kept", sourcePath: "/old/site/data/kept.geojson" }),
      layer({ id: "unknown", sourcePath: "/old/site/data/unknown.geojson" }),
    ];
    const references = buildProjectLocalReferences(
      project.layers.map((item) => item.sourcePath as string),
      "/old/site/site.geolibre.json",
    );
    const exists = existsIn(
      ["/new/site/data/roads.geojson", "/old/site/data/kept.geojson"],
      ["/old/site/data/unknown.geojson"],
    );
    const outcome = await resolveProjectLocalReferences(
      project,
      "/new/site/site.geolibre.json",
      references,
      exists,
    );
    assert.deepEqual(outcome.relocated, [
      { from: "/old/site/data/roads.geojson", to: "/new/site/data/roads.geojson" },
    ]);
    assert.deepEqual(outcome.missing, ["/old/shared/dem.tif"]);
    assert.equal(project.layers[0].sourcePath, "/new/site/data/roads.geojson");
    assert.equal(project.layers[1].sourcePath, "/old/shared/dem.tif");
    assert.equal(project.layers[2].sourcePath, "/old/site/data/kept.geojson");
    assert.equal(
      project.layers[3].sourcePath,
      "/old/site/data/unknown.geojson",
      "unverifiable paths are left to the folder-authorization prompt",
    );
  });

  it("treats a relative location it cannot check as the new home when the old one is gone", async () => {
    const project = createEmptyProject();
    project.layers = [layer({ id: "roads", sourcePath: "/old/site/data/roads.geojson" })];
    const references = buildProjectLocalReferences(
      ["/old/site/data/roads.geojson"],
      "/old/site/p.geolibre",
    );
    const outcome = await resolveProjectLocalReferences(
      project,
      "/moved/site/p.geolibre",
      references,
      existsIn([], ["/moved/site/data/roads.geojson"]),
    );
    assert.equal(outcome.relocated.length, 1);
    assert.equal(project.layers[0].sourcePath, "/moved/site/data/roads.geojson");
  });

  it("does nothing without a block or when the project is not on a local path", async () => {
    const project = createEmptyProject();
    project.layers = [layer({ id: "roads", sourcePath: "/old/roads.geojson" })];
    const outcome = await resolveProjectLocalReferences(
      project,
      "/x/p.geolibre",
      null,
      existsIn([]),
    );
    assert.deepEqual(outcome, { relocated: [], missing: [] });
    assert.equal(project.layers[0].sourcePath, "/old/roads.geojson");
  });

  it("orders relocation candidates from the recorded relative path to the bare name", () => {
    const references = buildProjectLocalReferences(
      ["/old/shared/dem/srtm.tif"],
      "/old/site/p.geolibre",
    );
    assert.deepEqual(relocationCandidates("/old/shared/dem/srtm.tif", references, "/picked"), [
      "/picked/shared/dem/srtm.tif",
      "/picked/dem/srtm.tif",
      "/picked/srtm.tif",
    ]);
    assert.deepEqual(relocationCandidates("/a/b.tif", null, "/picked"), ["/picked/b.tif"]);
  });

  it("matches missing files under a picked folder", async () => {
    const references = buildProjectLocalReferences(
      ["/old/shared/dem/srtm.tif", "/old/shared/roads.geojson"],
      "/old/site/p.geolibre",
    );
    const result = await matchMissingFilesInFolder(
      ["/old/shared/dem/srtm.tif", "/old/shared/roads.geojson"],
      references,
      "/usb/backup",
      existsIn(["/usb/backup/srtm.tif"]),
    );
    assert.deepEqual(result.found, [
      { from: "/old/shared/dem/srtm.tif", to: "/usb/backup/srtm.tif" },
    ]);
    assert.deepEqual(result.stillMissing, ["/old/shared/roads.geojson"]);
  });

  it("hands the pending relocation to exactly the project it belongs to", () => {
    setPendingLocalRelocation({
      projectPath: "/p/a.geolibre",
      references: null,
      missing: ["/x"],
      relocated: [],
    });
    assert.equal(takePendingLocalRelocation("/p/other.geolibre"), null);
    assert.equal(takePendingLocalRelocation("/p/a.geolibre"), null, "a mismatch clears it");
    setPendingLocalRelocation({
      projectPath: "/p/a.geolibre",
      references: null,
      missing: ["/x"],
      relocated: [],
    });
    assert.deepEqual(takePendingLocalRelocation("/p/a.geolibre")?.missing, ["/x"]);
    assert.equal(takePendingLocalRelocation("/p/a.geolibre"), null);
  });
});
