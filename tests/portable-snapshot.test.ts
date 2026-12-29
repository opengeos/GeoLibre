import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { createEmptyProject, parseProject, type GeoLibreLayer } from "@geolibre/core";
import {
  buildPortableProjectText,
  exportPortableSnapshot,
  planPortableSnapshot,
  PortableSnapshotError,
  portableSnapshotFolderName,
  safeBundleFileName,
  verifyPortableSnapshot,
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

/** An in-memory filesystem with the same refusal rules as the desktop adapter. */
function memoryIo(initial: Record<string, Uint8Array | string>) {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  for (const [path, value] of Object.entries(initial)) {
    files.set(path, typeof value === "string" ? new TextEncoder().encode(value) : value);
  }
  const io: PortableSnapshotIo = {
    readFile: async (path) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`No such file: ${path}`);
      return bytes;
    },
    writeNewFile: async (path, bytes) => {
      if (files.has(path)) throw new Error(`File exists: ${path}`);
      files.set(path, bytes);
    },
    mkdir: async (path) => {
      dirs.add(path);
    },
    exists: async (path) => files.has(path) || dirs.has(path),
    fileSize: async (path) => files.get(path)?.byteLength,
    now: () => new Date("2026-12-27T10:00:00Z"),
  };
  return { io, files, dirs };
}

const nodeSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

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

describe("portable snapshot bundle v1 ", () => {
  it("names bundle files safely and resolves collisions", () => {
    assert.equal(safeBundleFileName("a/b\\c:d*.geojson"), "a_b_c_d_.geojson");
    assert.equal(safeBundleFileName("..hidden"), "_hidden");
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
    assert.ok(dirs.has("/out/Sample-pilot.geolibre-snapshot/data"));
    const manifest = result.manifest;
    assert.equal(manifest.format, "geolibre-portable-snapshot");
    assert.equal(manifest.version, 1);
    assert.equal(manifest.createdAt, "2026-12-27T10:00:00.000Z");
    assert.equal(manifest.project.sourcePath, "/gis/site/site.geolibre.json");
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

    // Verification passes, and catches tampering and loss.
    assert.equal(
      (await verifyPortableSnapshot(io, "/out/Sample-pilot.geolibre-snapshot")).ok,
      true,
    );
    files.set("/out/Sample-pilot.geolibre-snapshot/data/tiles.mbtiles", new Uint8Array([0]));
    files.delete("/out/Sample-pilot.geolibre-snapshot/data/roads-2.geojson");
    const broken = await verifyPortableSnapshot(io, "/out/Sample-pilot.geolibre-snapshot");
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.mismatched, ["data/tiles.mbtiles"]);
    assert.deepEqual(broken.missing, ["data/roads-2.geojson"]);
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
      generator: { name: "t", version: "0" },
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

  it("never overwrites and refuses oversize data before copying anything", async () => {
    const existing = memoryIo({
      "/gis/site/data/roads.geojson": "{}",
      "/gis/shared/tiles.mbtiles": "x",
      "/gis/other/roads.geojson": "{}",
    });
    await existing.io.mkdir("/out/taken.geolibre-snapshot");
    await assert.rejects(
      exportPortableSnapshot(existing.io, sampleProject(), {
        destinationDir: "/out/taken.geolibre-snapshot",
        sourceProjectPath: null,
        generator: { name: "t", version: "0" },
      }),
      (error: unknown) =>
        error instanceof PortableSnapshotError && error.code === "destination-exists",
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
        generator: { name: "t", version: "0" },
        maxFileBytes: 10,
      }),
      (error: unknown) => error instanceof PortableSnapshotError && error.code === "too-large",
    );
    assert.equal(big.dirs.size, 0, "size gate runs before any folder is created");

    const missing = memoryIo({ "/gis/site/data/roads.geojson": "{}" });
    await assert.rejects(
      exportPortableSnapshot(missing.io, sampleProject(), {
        destinationDir: "/out/missing.geolibre-snapshot",
        sourceProjectPath: null,
        generator: { name: "t", version: "0" },
      }),
      (error: unknown) => error instanceof PortableSnapshotError && error.code === "source-missing",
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
