import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

// The driver's pure helpers. It is plain JavaScript outside the build, so it
// is loaded by path; importing it runs no command.
describe("geolibre-digitize driver helpers", async () => {
  const driver = await import(
    pathToFileURL(join(root, "skills/geolibre-digitize/scripts/digitize.mjs")).href
  );
  type Point = [number, number];

  const corners = (ring: Point[]) =>
    ring.map((point, i) => {
      const [ax, ay] = ring[(i + ring.length - 1) % ring.length];
      const [cx, cy] = ring[(i + 1) % ring.length];
      const dot = (ax - point[0]) * (cx - point[0]) + (ay - point[1]) * (cy - point[1]);
      const lengths =
        Math.hypot(ax - point[0], ay - point[1]) * Math.hypot(cx - point[0], cy - point[1]);
      return Math.abs(dot / lengths);
    });

  it("squares a hand-placed outline and keeps its rotation", () => {
    const sketch: Point[] = [
      [0, 0],
      [100, 3],
      [102, 60],
      [50, 58],
      [49, 100],
      [-2, 99],
    ];
    const turn = (Math.PI / 180) * 30;
    const rotated = sketch.map(
      ([x, y]): Point => [
        x * Math.cos(turn) - y * Math.sin(turn),
        x * Math.sin(turn) + y * Math.cos(turn),
      ],
    );
    for (const ring of [sketch, rotated]) {
      const squared: Point[] = driver.squareRing(ring);
      assert.equal(squared.length, ring.length);
      // Every corner is a right angle, and no vertex moved far.
      for (const cosine of corners(squared)) assert.ok(cosine < 0.01, `corner cosine ${cosine}`);
      squared.forEach(([x, y], i) => {
        assert.ok(Math.hypot(x - ring[i][0], y - ring[i][1]) < 5, `vertex ${i} moved`);
      });
    }
  });

  it("leaves a shape that is not rectilinear alone", () => {
    const kite: Point[] = [
      [0, 0],
      [100, 0],
      [50, 80],
      [20, 60],
    ];
    assert.equal(driver.squareRing(kite), kite);
  });

  it("parses switches, values and tag-form fields", () => {
    assert.deepEqual(
      driver.parseArgs(["--fast", "f.json", "--osm=a.osm", "--zoom", "19", "--center=-1,2"]),
      { _: ["f.json"], fast: true, osm: "a.osm", zoom: "19", center: "-1,2" },
    );
    assert.deepEqual(driver.parseField("addr:housenumber:point"), {
      name: "addr:housenumber",
      geometry: "point",
    });
    assert.deepEqual(driver.parseField("roof:shape"), { name: "roof:shape", geometry: "all" });
  });

  it("writes shared nodes once and holes as a multipolygon relation", () => {
    const square = (x: number, y: number, size: number): Point[] => [
      [x, y],
      [x + size, y],
      [x + size, y + size],
      [x, y + size],
      [x, y],
    ];
    const xml: string = driver.toOsmXml([
      { geometry: { type: "Polygon", coordinates: [square(0, 0, 10)] }, properties: { a: "1" } },
      {
        geometry: { type: "Polygon", coordinates: [square(20, 0, 10), square(23, 3, 2)] },
        properties: { building: "yes", name: "Court & Co", type: "site" },
      },
      {
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [10, 0],
            [40, 0],
          ],
        },
        properties: { highway: "path" },
      },
      { geometry: { type: "Point", coordinates: [5, 5] }, properties: { natural: "tree" } },
    ]);
    const count = (pattern: RegExp) => (xml.match(pattern) ?? []).length;
    // 4 + 4 + 4 ring corners, 1 new line end (two are shared), 1 tagged point.
    assert.equal(count(/<node /g), 14);
    assert.equal(count(/<way /g), 4);
    assert.equal(count(/<relation /g), 1);
    assert.equal(count(/role="outer"/g), 1);
    assert.equal(count(/role="inner"/g), 1);
    assert.equal(count(/k="type" v="multipolygon"/g), 1);
    assert.equal(count(/k="type" v="site"/g), 0);
    assert.match(xml, /v="Court &amp; Co"/);
    assert.match(xml, /upload="false"/);
  });

  it("cleans a sketch for export", () => {
    assert.deepEqual(
      driver.cleanFeature({
        id: "feature-1",
        geometry: {
          type: "MultiPolygon",
          coordinates: [
            [
              [
                [0.123456789, 1],
                [1, 1],
                [1, 0],
                [0.123456789, 1],
              ],
            ],
          ],
        },
        properties: { __gm_id: "x", building: "yes", name: "" },
      }),
      {
        type: "Feature",
        properties: { building: "yes" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0.1234568, 1],
              [1, 1],
              [1, 0],
              [0.1234568, 1],
            ],
          ],
        },
      },
    );
  });

  it("reports a JSON error when draw receives features as an object", () => {
    const home = mkdtempSync(join(tmpdir(), "geolibre-digitize-test-"));
    try {
      const stateDir = join(home, ".cache", "geolibre-digitize");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "digitize.json"),
        JSON.stringify({ session: "digitize", dir: home, look: { center: [0, 0], zoom: 18 } }),
      );
      const script = join(root, "skills/geolibre-digitize/scripts/digitize.mjs");
      const res = spawnSync(process.execPath, [script, "draw", "-", "--session", "digitize"], {
        input: JSON.stringify({ features: {} }),
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      assert.equal(res.status, 1);
      assert.equal(res.stderr.trim(), "");
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /"features" must be an array/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("applies --zoom over the frame zoom in goto", () => {
    const params = driver.resolveGoto(
      { frame: "1", zoom: "19" },
      { frames: [{ center: [10, 20], zoom: 16 }] },
    );
    assert.deepEqual(params.center, [10, 20]);
    assert.equal(params.zoom, 19);
  });

  it("reports pgrep ENOENT distinctly from other pgrep spawn failures", () => {
    const missingPgrep = driver.displayEnv(
      () => ({ error: Object.assign(new Error("spawnSync pgrep ENOENT"), { code: "ENOENT" }) }),
      { platform: "linux", env: {} },
    );
    assert.match(missingPgrep.error, /pgrep not found/);
    assert.match(missingPgrep.error, /DISPLAY/);
    assert.match(missingPgrep.error, /--headless/);

    const deniedPgrep = driver.displayEnv(
      () => ({ error: Object.assign(new Error("spawnSync pgrep EACCES"), { code: "EACCES" }) }),
      { platform: "linux", env: {} },
    );
    assert.doesNotMatch(deniedPgrep.error, /pgrep not found/);
    assert.match(deniedPgrep.error, /EACCES/);
    assert.match(deniedPgrep.error, /DISPLAY/);
    assert.match(deniedPgrep.error, /--headless/);
  });

  it("sweeps stale run files from dead pids while keeping live ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "geolibre-digitize-sweep-"));
    try {
      const deadFile = join(dir, ".run-424242-abc123.js");
      const liveFile = join(dir, ".run-515151-def456.js");
      const ownFile = join(dir, `.run-${process.pid}-ghi789.js`);
      const otherFile = join(dir, "digitize.json");
      writeFileSync(deadFile, "");
      writeFileSync(liveFile, "");
      writeFileSync(ownFile, "");
      writeFileSync(otherFile, "{}");

      driver.sweepStaleRunFiles(dir, (pid: number) => pid === 515151);

      assert.equal(existsSync(deadFile), false);
      assert.equal(existsSync(liveFile), true);
      assert.equal(existsSync(ownFile), true);
      assert.equal(existsSync(otherFile), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
