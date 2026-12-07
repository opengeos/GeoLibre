import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The digitizing skill (skills/geolibre-digitize) drives a running GeoLibre
// from outside, through the `?embed=1` command bridge. It ships outside the
// build, so nothing else notices when a command it sends is renamed or removed.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const skillSources = ["scripts/digitize.mjs", "scripts/inpage.js"].map((file) =>
  read(join("skills/geolibre-digitize", file)),
);
const scriptingApi = read("apps/geolibre-desktop/src/lib/scripting/scriptingApi.ts");
const embedBridge = read("apps/geolibre-desktop/src/hooks/useEmbedBridge.ts");
const commandBridge = read("apps/geolibre-desktop/src/hooks/useCommandBridge.ts");

describe("geolibre-digitize skill", () => {
  it("sends only commands the scripting API handles", () => {
    const sent = new Set<string>();
    for (const source of skillSources) {
      for (const match of source.matchAll(/\.cmd\(\s*"([A-Za-z]+)"/g)) sent.add(match[1]);
    }
    assert.ok(sent.size >= 6, `expected the skill's bridge commands, found ${[...sent]}`);
    for (const method of sent) {
      assert.match(
        scriptingApi,
        new RegExp(`^\\s{4}(async )?${method}(:|\\()`, "m"),
        `the skill sends "${method}", which is no longer a scripting handler`,
      );
    }
  });

  it("uses bridge message types the app still answers", () => {
    const inpage = skillSources[1];
    for (const [type, host] of [
      ["geolibre:command", commandBridge],
      ["geolibre:result", commandBridge],
      ["geolibre:request-state", embedBridge],
      ["geolibre:state", embedBridge],
      ["geolibre:load-project", embedBridge],
    ] as const) {
      assert.ok(inpage.includes(`"${type}"`), `the skill no longer uses ${type}`);
      assert.ok(host.includes(`"${type}"`), `the app no longer handles ${type}`);
    }
  });

  it("finds the Sketches layer by the source kind the Geo Editor writes", () => {
    const state = read("packages/plugins/src/geo-editor-state.ts");
    const kind = /SKETCHES_SOURCE_KIND = "([^"]+)"/.exec(state)?.[1];
    assert.ok(kind, "SKETCHES_SOURCE_KIND moved; update this test and the skill");
    assert.ok(
      skillSources[1].includes(`sourceKind === "${kind}"`),
      `the skill no longer looks for sourceKind "${kind}"`,
    );
  });

  it("names its directory in the frontmatter", () => {
    const skill = read("skills/geolibre-digitize/SKILL.md");
    assert.match(skill, /^---\nname: geolibre-digitize\ndescription: \S/);
  });
});
