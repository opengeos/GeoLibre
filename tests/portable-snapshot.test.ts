import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { createEmptyProject, parseProject, type GeoLibreLayer } from "@geolibre/core";
import {
  buildPortableProjectText,
  exportPortableSnapshot,
  planPortableSnapshot,
  planPortableSnapshotFiles,
  PortableSnapshotError,
  portableSnapshotFolderName,
  portableSnapshotSidecarCandidates,
  safeBundleFileName,
  type PortableSnapshotIo,
} from "../apps/geolibre-desktop/src/lib/file-io/portable-snapshot";
import {
  readProjectLocalReferences,
  resolveProjectLocalReferences,
} from "../apps/geolibre-desktop/src/lib/file-io/project-local-references";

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

const nodeSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encode = (text: string) => new TextEncoder().encode(text);

const UNSUPPORTED = /\.(txt|gdb)$/;

/**
 * An in-memory filesystem with the staging semantics of the desktop adapter:
 * `begin` creates `<dest>.partial`, copies land there, `finish` renames,
 * `discard` removes. Entries ending in `/` are folders.
 */
function memoryIo(initial: Record<string, Uint8Array | string>, failCopyOf?: string) {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  for (const [path, value] of Object.entries(initial)) {
    if (path.endsWith("/")) dirs.add(path.slice(0, -1));
    else files.set(path, typeof value === "string" ? encode(value) : value);
  }
  const io: PortableSnapshotIo = {
    stat: async (path) => {
      if (dirs.has(path)) return { kind: "directory", bytes: 0 };
      if (UNSUPPORTED.test(path)) return { kind: "unsupported", bytes: 0 };
      const bytes = files.get(path);
      return bytes ? { kind: "file", bytes: bytes.byteLength } : { kind: "missing", bytes: 0 };
    },
    begin: async (destinationDir) => {
      const staging = `${destinationDir}.partial`;
      if (dirs.has(destinationDir)) {
        throw new PortableSnapshotError("Destination already exists", "destination-exists", {
          destinationDir,
        });
      }
      if (dirs.has(staging)) {
        throw new PortableSnapshotError("A leftover folder is in the way", "destination-exists", {
          destinationDir,
          stagingDir: staging,
        });
      }
      dirs.add(staging);
      dirs.add(`${staging}/data`);
      return staging;
    },
    copyFile: async (stagingDir, sourcePath, file) => {
      if (!dirs.has(stagingDir)) throw new Error(`Not a staging folder: ${stagingDir}`);
      if (sourcePath === failCopyOf) throw new Error(`disk full while copying ${sourcePath}`);
      const bytes = files.get(sourcePath);
      if (!bytes) throw new Error(`No such file: ${sourcePath}`);
      const target = `${stagingDir}/${file}`;
      if (files.has(target)) throw new Error(`File exists: ${target}`);
      files.set(target, bytes);
      return { bytes: bytes.byteLength, sha256: nodeSha256(bytes) };
    },
    writeText: async (stagingDir, file, text) => {
      if (!dirs.has(stagingDir)) throw new Error(`Not a staging folder: ${stagingDir}`);
      const target = `${stagingDir}/${file}`;
      if (files.has(target)) throw new Error(`File exists: ${target}`);
      const bytes = encode(text);
      files.set(target, bytes);
      return { bytes: bytes.byteLength, sha256: nodeSha256(bytes) };
    },
    finish: async (stagingDir) => {
      const finalDir = stagingDir.replace(/\.partial$/, "");
      if (dirs.has(finalDir)) throw new Error(`Destination already exists: ${finalDir}`);
      for (const path of [...files.keys()]) {
        if (path.startsWith(`${stagingDir}/`)) {
          files.set(path.replace(stagingDir, finalDir), files.get(path)!);
          files.delete(path);
        }
      }
      for (const dir of [...dirs]) {
        if (dir === stagingDir || dir.startsWith(`${stagingDir}/`)) {
          dirs.delete(dir);
          dirs.add(dir.replace(stagingDir, finalDir));
        }
      }
      return finalDir;
    },
    discard: async (stagingDir) => {
      for (const path of [...files.keys()])
        if (path.startsWith(`${stagingDir}/`)) files.delete(path);
      for (const dir of [...dirs])
        if (dir === stagingDir || dir.startsWith(`${stagingDir}/`)) dirs.delete(dir);
    },
    now: () => new Date("2026-12-27T10:00:00Z"),
  };
  return { io, files, dirs };
}

function sampleProject() {
  const project = createEmptyProject();
  project.name = "Sample pilot";
  project.layers = [
    layer({
      id: "roads",
      sourcePath: "/gis/site/data/roads.geojson",
      metadata: { localFileReloadable: true },
    }),
    layer({
      id: "tiles",
      type: "raster",
      sourcePath: "/gis/shared/tiles.mbtiles",
      source: {
        type: "raster",
        tiles: [
          `geolibre-mbtiles://localhost/{z}/{x}/{y}?path=${encodeURIComponent("/gis/shared/tiles.mbtiles")}`,
        ],
      } as GeoLibreLayer["source"],
    }),
    layer({ id: "other-roads", sourcePath: "/gis/other/roads.geojson" }),
  ];
  return project;
}

const generator = { name: "t", version: "0" };

describe("portable snapshot bundle v1 ", () => {
  it("names bundle files safely and resolves collisions", () => {
    assert.equal(safeBundleFileName("a/b\\c:d*.geojson"), "a_b_c_d_.geojson");
    assert.equal(safeBundleFileName("..hidden"), "_hidden");
    // Windows reserved device names and trailing dots or spaces.
    assert.equal(safeBundleFileName("CON.geojson"), "_CON.geojson");
    assert.equal(safeBundleFileName("nul"), "_nul");
    assert.equal(safeBundleFileName("com1.tif"), "_com1.tif");
    assert.equal(safeBundleFileName("console.geojson"), "console.geojson");
    assert.equal(safeBundleFileName("trailing. . "), "trailing");
    assert.equal(
      portableSnapshotFolderName("Sample pilot  v2"),
      "Sample-pilot-v2.geolibre-snapshot",
    );
    assert.equal(portableSnapshotFolderName("///"), "project.geolibre-snapshot");
    assert.deepEqual(
      planPortableSnapshot([
        "/a/roads.geojson",
        "/b/roads.geojson",
        "/a/roads.geojson",
        "/c/Roads.geojson",
      ]),
      [
        { sourcePath: "/a/roads.geojson", file: "data/roads.geojson" },
        { sourcePath: "/b/roads.geojson", file: "data/roads-2.geojson" },
        { sourcePath: "/c/Roads.geojson", file: "data/Roads-3.geojson" },
      ],
    );
  });

  it("writes project, copies and a manifest whose checksums match the bytes", async () => {
    const roads = '{"type":"FeatureCollection","features":[]}';
    const tiles = new Uint8Array([83, 81, 76, 105, 116, 101, 0, 1, 2, 3]);
    const { io, files, dirs } = memoryIo({
      "/gis/site/data/roads.geojson": roads,
      "/gis/shared/tiles.mbtiles": tiles,
      "/gis/other/roads.geojson": roads,
    });
    const result = await exportPortableSnapshot(io, sampleProject(), {
      destinationDir: "/out/Sample-pilot.geolibre-snapshot",
      sourceProjectPath: "/gis/site/site.geolibre.json",
      generator: { name: "GeoLibre", version: "test" },
    });
    assert.equal(result.destinationDir, "/out/Sample-pilot.geolibre-snapshot");
    assert.ok(dirs.has("/out/Sample-pilot.geolibre-snapshot/data"));
    assert.ok(!dirs.has("/out/Sample-pilot.geolibre-snapshot.partial"), "staging renamed away");
    assert.ok(
      [...files.keys()].every((path) => !path.includes(".partial/")),
      "no file stays under the staging name",
    );
    const manifest = result.manifest;
    assert.equal(manifest.format, "geolibre-portable-snapshot");
    assert.equal(manifest.version, 1);
    assert.equal(manifest.createdAt, "2026-12-27T10:00:00.000Z");
    assert.equal(manifest.project.sourcePath, "/gis/site/site.geolibre.json");
    assert.deepEqual(manifest.skipped, []);
    assert.deepEqual(
      manifest.files.map((f) => f.file),
      ["data/roads.geojson", "data/tiles.mbtiles", "data/roads-2.geojson"],
    );
    for (const entry of manifest.files) {
      const bytes = files.get(`/out/Sample-pilot.geolibre-snapshot/${entry.file}`);
      assert.ok(bytes, entry.file);
      assert.equal(entry.bytes, bytes.byteLength);
      assert.equal(entry.sha256, nodeSha256(bytes), `sha256 of ${entry.file}`);
    }
    const projectBytes = files.get(result.projectPath)!;
    assert.equal(manifest.project.sha256, nodeSha256(projectBytes));
    assert.equal(
      manifest.totalBytes,
      manifest.files.reduce((n, f) => n + f.bytes, 0) + projectBytes.byteLength,
    );
    // The manifest on disk is the one returned.
    assert.deepEqual(
      JSON.parse(new TextDecoder().decode(files.get(result.manifestPath)!)),
      manifest,
    );

    // The project inside points at the copies and carries relative references.
    const text = new TextDecoder().decode(projectBytes);
    const project = parseProject(text);
    assert.equal(
      project.layers[0].sourcePath,
      "/out/Sample-pilot.geolibre-snapshot/data/roads.geojson",
    );
    assert.equal(
      project.layers[1].sourcePath,
      "/out/Sample-pilot.geolibre-snapshot/data/tiles.mbtiles",
    );
    assert.match(
      (project.layers[1].source as { tiles: string[] }).tiles[0],
      new RegExp(
        encodeURIComponent("/out/Sample-pilot.geolibre-snapshot/data/tiles.mbtiles").replace(
          /[.*+?^${}()|[\]\\]/g,
          "\\$&",
        ),
      ),
    );
    const references = readProjectLocalReferences(text);
    assert.deepEqual(
      references?.entries.map((e) => e.relative),
      ["data/roads.geojson", "data/tiles.mbtiles", "data/roads-2.geojson"],
    );
  });

  it("reopens from another path: a moved bundle repoints its layers", async () => {
    const { io, files } = memoryIo({
      "/gis/site/data/roads.geojson": "{}",
      "/gis/shared/tiles.mbtiles": "x",
      "/gis/other/roads.geojson": "{}",
    });
    const result = await exportPortableSnapshot(io, sampleProject(), {
      destinationDir: "/out/snap.geolibre-snapshot",
      sourceProjectPath: null,
      generator,
    });
    const text = new TextDecoder().decode(files.get(result.projectPath)!);
    // Simulate copying the folder to a USB stick on another machine.
    const movedDir = "/Volumes/USB/snap.geolibre-snapshot";
    const moved = new Set(
      [...files.keys()]
        .filter((path) => path.startsWith("/out/snap.geolibre-snapshot/"))
        .map((path) => path.replace("/out/snap.geolibre-snapshot", movedDir)),
    );
    const project = parseProject(text);
    const outcome = await resolveProjectLocalReferences(
      project,
      `${movedDir}/project.geolibre.json`,
      readProjectLocalReferences(text),
      async (path) => moved.has(path),
    );
    assert.equal(outcome.missing.length, 0);
    assert.equal(outcome.relocated.length, 3);
    assert.equal(project.layers[0].sourcePath, `${movedDir}/data/roads.geojson`);
    assert.equal(project.layers[2].sourcePath, `${movedDir}/data/roads-2.geojson`);
    assert.match((project.layers[1].source as { tiles: string[] }).tiles[0], /Volumes%2FUSB/);
  });

  it("copies shapefile and raster sidecars under their source's bundle name", async () => {
    assert.deepEqual(
      portableSnapshotSidecarCandidates("/gis/ROADS.SHP").map((c) => c.path),
      ["/gis/ROADS.DBF", "/gis/ROADS.SHX", "/gis/ROADS.PRJ", "/gis/ROADS.CPG"],
    );
    assert.deepEqual(
      portableSnapshotSidecarCandidates("/gis/dem.tif").map((c) => c.path),
      ["/gis/dem.tif.aux.xml", "/gis/dem.tif.ovr", "/gis/dem.tfw", "/gis/dem.wld"],
    );
    assert.deepEqual(portableSnapshotSidecarCandidates("/gis/roads.geojson"), []);

    const { io, files } = memoryIo({
      "/a/roads.shp": "shp-a",
      "/a/roads.dbf": "dbf-a",
      "/a/roads.prj": "prj-a",
      "/b/roads.shp": "shp-b",
      "/b/roads.dbf": "dbf-b",
      "/r/dem.tif": "tif",
      "/r/dem.tif.aux.xml": "rat",
      "/r/dem.tfw": "world",
    });
    const project = createEmptyProject();
    project.name = "Sidecars";
    project.layers = [
      layer({ id: "a", sourcePath: "/a/roads.shp" }),
      layer({ id: "b", sourcePath: "/b/roads.shp" }),
      layer({ id: "dem", type: "raster", sourcePath: "/r/dem.tif" }),
    ];
    const plan = await planPortableSnapshotFiles(io, [
      "/a/roads.shp",
      "/b/roads.shp",
      "/r/dem.tif",
    ]);
    assert.deepEqual(
      plan.files.map((f) => [f.file, f.sidecarOf ?? null]),
      [
        ["data/roads.shp", null],
        ["data/roads-2.shp", null],
        ["data/dem.tif", null],
        ["data/roads.dbf", "data/roads.shp"],
        ["data/roads.prj", "data/roads.shp"],
        ["data/roads-2.dbf", "data/roads-2.shp"],
        ["data/dem.tif.aux.xml", "data/dem.tif"],
        ["data/dem.tfw", "data/dem.tif"],
      ],
    );
    const result = await exportPortableSnapshot(io, project, {
      destinationDir: "/out/s.geolibre-snapshot",
      sourceProjectPath: null,
      generator,
    });
    assert.equal(
      new TextDecoder().decode(files.get("/out/s.geolibre-snapshot/data/roads-2.dbf")),
      "dbf-b",
    );
    assert.equal(result.manifest.files.length, 8);
    // Only the referenced sources are rewritten and listed as relative references.
    const text = new TextDecoder().decode(files.get(result.projectPath)!);
    assert.deepEqual(
      readProjectLocalReferences(text)?.entries.map((e) => e.relative),
      ["data/roads.shp", "data/roads-2.shp", "data/dem.tif"],
    );
  });

  it("skips folder-backed and unsupported sources, keeping their references", async () => {
    const { io, files } = memoryIo({
      "/gis/site/data/roads.geojson": "{}",
      "/gis/parcels.gdb/": "",
      "/gis/notes.txt": "n",
    });
    const project = createEmptyProject();
    project.name = "Mixed";
    project.layers = [
      layer({ id: "roads", sourcePath: "/gis/site/data/roads.geojson" }),
      layer({ id: "parcels", sourcePath: "/gis/parcels.gdb", metadata: { gdbLayer: "parcels" } }),
      layer({ id: "notes", sourcePath: "/gis/notes.txt" }),
    ];
    const result = await exportPortableSnapshot(io, project, {
      destinationDir: "/out/m.geolibre-snapshot",
      sourceProjectPath: null,
      generator,
    });
    assert.deepEqual(result.manifest.skipped, [
      { sourcePath: "/gis/parcels.gdb", reason: "directory" },
      { sourcePath: "/gis/notes.txt", reason: "unsupported" },
    ]);
    assert.deepEqual(
      result.manifest.files.map((f) => f.file),
      ["data/roads.geojson"],
    );
    const written = parseProject(new TextDecoder().decode(files.get(result.projectPath)!));
    assert.equal(written.layers[0].sourcePath, "/out/m.geolibre-snapshot/data/roads.geojson");
    assert.equal(written.layers[1].sourcePath, "/gis/parcels.gdb");
    assert.equal(written.layers[2].sourcePath, "/gis/notes.txt");
  });

  it("never overwrites and refuses missing or oversize data before creating anything", async () => {
    const existing = memoryIo({
      "/gis/site/data/roads.geojson": "{}",
      "/gis/shared/tiles.mbtiles": "x",
      "/gis/other/roads.geojson": "{}",
      "/out/taken.geolibre-snapshot/": "",
      "/out/stale.geolibre-snapshot.partial/": "",
    });
    await assert.rejects(
      exportPortableSnapshot(existing.io, sampleProject(), {
        destinationDir: "/out/taken.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
      }),
      (error: unknown) =>
        error instanceof PortableSnapshotError &&
        error.code === "destination-exists" &&
        error.detail?.stagingDir === undefined,
    );
    // A leftover staging folder from a crashed attempt is reported by name.
    await assert.rejects(
      exportPortableSnapshot(existing.io, sampleProject(), {
        destinationDir: "/out/stale.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
      }),
      (error: unknown) =>
        error instanceof PortableSnapshotError &&
        error.code === "destination-exists" &&
        error.detail?.stagingDir === "/out/stale.geolibre-snapshot.partial",
    );

    const big = memoryIo({
      "/gis/site/data/roads.geojson": "x".repeat(50),
      "/gis/shared/tiles.mbtiles": "x",
      "/gis/other/roads.geojson": "{}",
    });
    await assert.rejects(
      exportPortableSnapshot(big.io, sampleProject(), {
        destinationDir: "/out/big.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
        maxFileBytes: 10,
      }),
      (error: unknown) => error instanceof PortableSnapshotError && error.code === "too-large",
    );
    await assert.rejects(
      exportPortableSnapshot(big.io, sampleProject(), {
        destinationDir: "/out/big.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
        maxTotalBytes: 52,
      }),
      (error: unknown) => error instanceof PortableSnapshotError && error.code === "too-large",
    );
    assert.equal(big.dirs.size, 0, "size gate runs before any folder is created");

    const missing = memoryIo({ "/gis/site/data/roads.geojson": "{}" });
    await assert.rejects(
      exportPortableSnapshot(missing.io, sampleProject(), {
        destinationDir: "/out/missing.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
      }),
      (error: unknown) => error instanceof PortableSnapshotError && error.code === "source-missing",
    );
    assert.equal(missing.dirs.size, 0, "a missing source fails before any folder is created");
  });

  it("discards the staging folder when a copy fails, leaving nothing behind", async () => {
    const { io, files, dirs } = memoryIo(
      {
        "/gis/site/data/roads.geojson": "{}",
        "/gis/shared/tiles.mbtiles": "x",
        "/gis/other/roads.geojson": "{}",
      },
      "/gis/shared/tiles.mbtiles",
    );
    await assert.rejects(
      exportPortableSnapshot(io, sampleProject(), {
        destinationDir: "/out/fail.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
      }),
      (error: unknown) =>
        error instanceof PortableSnapshotError &&
        error.code === "write-failed" &&
        /disk full/.test(error.message) &&
        error.detail?.leftover === null,
    );
    assert.equal([...files.keys()].filter((path) => path.startsWith("/out/")).length, 0);
    assert.equal([...dirs].filter((dir) => dir.startsWith("/out/")).length, 0);
    // The failed attempt does not block the next one.
    const retry = await exportPortableSnapshot(
      memoryIo({
        "/gis/site/data/roads.geojson": "{}",
        "/gis/shared/tiles.mbtiles": "x",
        "/gis/other/roads.geojson": "{}",
      }).io,
      sampleProject(),
      { destinationDir: "/out/fail.geolibre-snapshot", sourceProjectPath: null, generator },
    );
    assert.equal(retry.manifest.files.length, 3);
  });

  it("names the leftover folder when even the cleanup fails", async () => {
    const { io } = memoryIo(
      { "/gis/site/data/roads.geojson": "{}" },
      "/gis/site/data/roads.geojson",
    );
    const stubborn: PortableSnapshotIo = {
      ...io,
      discard: async () => {
        throw new Error("busy");
      },
    };
    const project = createEmptyProject();
    project.layers = [layer({ id: "roads", sourcePath: "/gis/site/data/roads.geojson" })];
    await assert.rejects(
      exportPortableSnapshot(stubborn, project, {
        destinationDir: "/out/busy.geolibre-snapshot",
        sourceProjectPath: null,
        generator,
      }),
      (error: unknown) =>
        error instanceof PortableSnapshotError &&
        error.code === "write-failed" &&
        error.detail?.leftover === "/out/busy.geolibre-snapshot.partial",
    );
  });

  it("keeps a project without local files portable too", () => {
    const project = createEmptyProject();
    project.name = "Empty";
    const text = buildPortableProjectText(project, "/out/e.geolibre-snapshot", []);
    assert.equal(readProjectLocalReferences(text), null);
    assert.equal(parseProject(text).name, "Empty");
  });
});
