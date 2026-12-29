import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseProject, PROJECT_VERSION } from "@geolibre/core";
import {
  compareDottedVersions,
  migrateProjectDocument,
  migrateProjectText,
  parseDottedVersion,
} from "../apps/geolibre-desktop/src/lib/file-io/project-migrations";
import { readProjectLocalReferences } from "../apps/geolibre-desktop/src/lib/file-io/project-local-references";

const FIXTURES = join(import.meta.dirname, "fixtures", "projects");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

describe("project format migration chain", () => {
  it("every fixture opens after migration", () => {
    const names = readdirSync(FIXTURES).filter((n) => n.endsWith(".geolibre.json"));
    assert.ok(names.length >= 5, `fixtures present: ${names.join(", ")}`);
    for (const name of names) {
      const migrated = migrateProjectText(fixture(name));
      const project = parseProject(migrated.text);
      assert.ok(project.name, name);
      assert.ok(Array.isArray(project.layers), name);
    }
  });

  it("parses and compares dotted versions", () => {
    assert.deepEqual(parseDottedVersion("0.2.0"), [0, 2, 0]);
    assert.deepEqual(parseDottedVersion("v1.10"), [1, 10]);
    assert.equal(parseDottedVersion("next"), null);
    assert.equal(parseDottedVersion(2), null);
    assert.ok(compareDottedVersions([0, 1, 0], [0, 2, 0]) < 0);
    assert.ok(compareDottedVersions([0, 10], [0, 9, 9]) > 0);
    assert.equal(compareDottedVersions([0, 2], [0, 2, 0]), 0);
  });

  it("upgrades a 0.1.0 MVP file: styles-map recovery and version bump", () => {
    const result = migrateProjectText(fixture("v0.1.0-mvp.geolibre.json"));
    assert.equal(result.fromVersion, "0.1.0");
    assert.equal(result.toVersion, PROJECT_VERSION);
    assert.deepEqual(result.applied, ["0.1.0→0.2.0"]);
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ["style-recovered", "version-upgraded"],
    );
    assert.equal(result.diagnostics[0].path, "$.layers[1].style");
    const project = parseProject(result.text);
    assert.equal(project.version, PROJECT_VERSION);
    // The wadis layer had its style only in the 0.1.0 map; it is inline now.
    assert.equal(project.layers[1].style.strokeColor, "#0ea5e9");
    assert.equal(project.layers[1].style.strokeWidth, 2);
    // The wells layer keeps its own inline style untouched.
    // (`circleColor` is a 0.1.0-era key the parser keeps but the typed style no longer names.)
    assert.equal(
      (project.layers[0].style as unknown as Record<string, unknown>).circleColor,
      "#1d4ed8",
    );
    assert.equal(project.metadata.author, "fixture", "other metadata is kept");
  });

  it("leaves a current 0.2.0 file untouched", () => {
    const text = fixture("v0.2.0-layer-groups.geolibre.json");
    const result = migrateProjectText(text);
    assert.equal(result.changed, false);
    assert.deepEqual(result.applied, []);
    assert.equal(result.text, text);
    const project = parseProject(result.text);
    assert.equal(project.layerGroups?.[0].id, "transport");
    assert.equal(project.layers[0].groupId, "transport");
  });

  it("is idempotent and keeps the bytes of a file it does not change", () => {
    const text = fixture("current-with-local-references.geolibre.json");
    const result = migrateProjectText(text);
    assert.equal(result.changed, false);
    assert.equal(
      result.text,
      text,
      "untouched text, so the local-reference reader sees the same bytes",
    );
    assert.ok(readProjectLocalReferences(result.text));
    // And a freshly migrated 0.1.0 file is stable on the second pass.
    const first = migrateProjectText(fixture("v0.1.0-mvp.geolibre.json"));
    const second = migrateProjectText(first.text);
    assert.equal(second.changed, false);
    assert.equal(second.text, first.text);
  });

  it("assumes 0.1.0 for a file without a version and walks the whole chain", () => {
    const result = migrateProjectText(fixture("missing-version.geolibre.json"));
    assert.equal(result.fromVersion, null);
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ["version-assumed", "style-recovered", "version-upgraded"],
    );
    const project = parseProject(result.text);
    assert.equal(project.version, PROJECT_VERSION);
    assert.equal(project.layers[0].style.fillColor, "#22c55e");
    // Without the chain the parser refuses the file.
    assert.throws(
      () => parseProject(fixture("missing-version.geolibre.json")),
      /missing required fields/,
    );
  });

  it("leaves a newer-format file untouched and says so", () => {
    const text = fixture("future-0.9.0.geolibre.json");
    const result = migrateProjectText(text);
    assert.equal(result.newerThanSupported, true);
    assert.equal(result.changed, false);
    assert.equal(result.text, text);
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ["newer-version"],
    );
    assert.match(result.diagnostics[0].message, /0\.9\.0/);
    assert.equal(parseProject(result.text).name, "From a newer GeoLibre", "still opens");
  });

  it("reports an unparseable version and opens the file as is", () => {
    const result = migrateProjectDocument({
      version: "geolibre-next",
      name: "x",
      mapView: { center: [0, 0], zoom: 1 },
      layers: [],
    });
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ["unknown-version"],
    );
    assert.equal(result.changed, false);
    assert.equal(result.toVersion, "geolibre-next");
  });

  it("passes non-objects and invalid JSON through for the parser to report", () => {
    assert.equal(migrateProjectDocument([1, 2]).changed, false);
    assert.equal(migrateProjectDocument(null).changed, false);
    const broken = migrateProjectText("{not json");
    assert.equal(broken.changed, false);
    assert.equal(broken.text, "{not json");
  });
});
