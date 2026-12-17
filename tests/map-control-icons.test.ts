import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

// index.css repaints the built-in map control icons as Lucide glyphs (issue
// #4147): one rule turns each listed button's icon into a mask filled with
// `currentColor`, and per-button rules pick the glyph. A listed button with no
// glyph would paint a solid square, and an upstream class rename would quietly
// bring back the old icon, so both are checked here.

const css = readFileSync(path.resolve("apps/geolibre-desktop/src/index.css"), "utf8");

/** The button classes listed in the rule that turns control icons into masks. */
function maskedButtonClasses(): string[] {
  const rule = css.match(/html\s+:is\(\.maplibregl-map, \.mapboxgl-map\)[^{]*\{[^}]*mask:/);
  assert.ok(rule, "the map control mask rule is missing from index.css");
  const list = rule[0].match(/button:is\(([^)]*)\)/);
  assert.ok(list, "the map control mask rule no longer lists its buttons");
  return [...list[1].matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
}

/** The button classes that set `--geolibre-ctrl-glyph`. */
function classesWithGlyph(): Set<string> {
  const found = new Set<string>();
  for (const m of css.matchAll(
    /([^{}]*)\{\s*--geolibre-ctrl-glyph:\s*var\(--geolibre-ctrl-glyph-([\w-]+)\)/g,
  )) {
    assert.match(
      css,
      new RegExp(`--geolibre-ctrl-glyph-${m[2]}:\\s*url\\(`),
      `--geolibre-ctrl-glyph-${m[2]} is used but never defined`,
    );
    for (const cls of m[1].matchAll(/\.([\w-]+)/g)) found.add(cls[1]);
  }
  return found;
}

describe("Lucide map control icons", () => {
  it("gives every masked button a glyph", () => {
    const masked = maskedButtonClasses();
    assert.ok(masked.length > 0);
    const glyphs = classesWithGlyph();
    for (const cls of masked) {
      assert.ok(
        glyphs.has(cls),
        `.${cls} is masked in index.css but sets no --geolibre-ctrl-glyph`,
      );
    }
    assert.ok(glyphs.has("layer-control-icon"), "the layer control icon sets no glyph");
  });

  it("paints the same buttons in forced-colours mode", () => {
    const block = css.match(/@media \(forced-colors: active\) \{[\s\S]*?button:is\(([^)]*)\)/);
    assert.ok(block, "the forced-colours block no longer lists the masked buttons");
    const forced = [...block[1].matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    assert.deepEqual(forced.sort(), maskedButtonClasses().sort());
  });

  it("targets classes MapLibre and Mapbox still draw icons for", () => {
    const stylesheet = (pkg: string) =>
      readFileSync(path.resolve("node_modules", pkg, "dist", `${pkg}.css`), "utf8");
    const shipped = {
      "maplibre-gl": stylesheet("maplibre-gl"),
      "mapbox-gl": stylesheet("mapbox-gl"),
    };
    for (const cls of maskedButtonClasses()) {
      const pkg = cls.startsWith("mapboxgl-") ? "mapbox-gl" : "maplibre-gl";
      assert.ok(
        new RegExp(`button\\.${cls}(?![\\w-])[^{}]*-ctrl-icon\\s*\\{[^}]*background-image`).test(
          shipped[pkg],
        ),
        `${pkg} no longer styles an icon for .${cls}; the Lucide rule is stale`,
      );
    }
  });

  it("targets the icon span maplibre-gl-layer-control builds", () => {
    const dist = path.resolve("node_modules/maplibre-gl-layer-control/dist");
    const text = readdirSync(dist)
      .filter((name) => name.endsWith(".js") || name.endsWith(".mjs"))
      .map((name) => readFileSync(path.join(dist, name), "utf8"))
      .join("\n");
    assert.match(
      text,
      /"layer-control-icon"/,
      "maplibre-gl-layer-control no longer builds a .layer-control-icon span; index.css masks it",
    );
  });
});
