#!/usr/bin/env node
// Drive GeoLibre's Geo Editor with real mouse input to digitize features from
// imagery. Each subcommand prints one JSON object on stdout. See ../SKILL.md.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INPAGE = fs.readFileSync(path.join(HERE, "inpage.js"), "utf8").replace(/^(\s*\/\/.*\n)+/, "");
const STATE_DIR = path.join(os.homedir(), ".cache", "geolibre-digitize");

const IMAGERY = {
  esri: {
    name: "Esri World Imagery",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles © Esri, Maxar, Earthstar Geographics, and the GIS User Community",
    maxzoom: 19,
  },
};

// Feature properties form fields, as name:geometry (geometry = all|polygon|line|point).
const DEFAULT_FIELDS =
  "building:polygon,highway:line,landuse:polygon,natural:all,waterway:line,amenity:all,name:all";

const STYLE = {
  fillColor: "#ff5a36",
  fillOpacity: 0.22,
  strokeColor: "#ff3b1f",
  strokeWidth: 2.5,
  strokeOpacity: 1,
  circleRadius: 6,
};

// ---------------------------------------------------------------- utilities

function fail(message) {
  process.stdout.write(JSON.stringify({ ok: false, error: message }, null, 2) + "\n");
  process.exit(1);
}

function done(value) {
  process.stdout.write(JSON.stringify({ ok: true, ...value }, null, 2) + "\n");
}

// Flags that never take a value, so `draw --fast features.json` keeps its file.
const SWITCHES = new Set([
  "fast",
  "force",
  "headless",
  "no-grid",
  "no-ids",
  "node-labels",
  "osm",
  "project",
]);

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = arg.slice(2, eq > 0 ? eq : undefined);
      if (SWITCHES.has(name)) opts[name] = eq > 0 ? arg.slice(eq + 1) !== "false" : true;
      else if (eq > 0) opts[name] = arg.slice(eq + 1);
      else if (i + 1 < argv.length && !/^--[a-z]/.test(argv[i + 1])) opts[name] = argv[++i];
      else opts[name] = true;
    } else opts._.push(arg);
  }
  return opts;
}

// A tag-form field as `name` or `name:geometry`. OSM keys carry colons of
// their own (`addr:housenumber`), so only a known geometry counts as a suffix.
function parseField(text) {
  const [, name, geometry = "all"] = text.match(/^(.+?)(?::(all|polygon|line|point))?$/);
  return { name, geometry };
}

function numbers(text, count, label) {
  const parts = String(text)
    .split(",")
    .map((part) => Number(part.trim()));
  if (parts.length !== count || parts.some((n) => !Number.isFinite(n))) {
    fail(`${label} needs ${count} comma-separated numbers, got "${text}"`);
  }
  return parts;
}

const statePath = (session) => path.join(STATE_DIR, `${session}.json`);

function loadState(session) {
  try {
    return JSON.parse(fs.readFileSync(statePath(session), "utf8"));
  } catch {
    fail(`no open "${session}" session; run: digitize.mjs open --center <lng,lat>`);
  }
}

function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(statePath(state.session), JSON.stringify(state, null, 2));
}

// A headed browser needs the desktop's display variables, which an agent's
// shell often lacks; borrow them from a running desktop process.
function displayEnv() {
  if (process.platform !== "linux" || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return {};
  const names = [
    "plasmashell",
    "gnome-shell",
    "kwin_wayland",
    "kwin_x11",
    "sway",
    "Xwayland",
    "xfce4-session",
    "cinnamon",
  ];
  for (const name of names) {
    const pid = spawnSync("pgrep", ["-u", String(os.userInfo().uid), "-x", name], {
      encoding: "utf8",
    })
      .stdout.trim()
      .split("\n")[0];
    if (!pid) continue;
    try {
      const env = {};
      for (const entry of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
        const eq = entry.indexOf("=");
        const key = entry.slice(0, eq);
        if (["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"].includes(key)) {
          env[key] = entry.slice(eq + 1);
        }
      }
      if (env.DISPLAY || env.WAYLAND_DISPLAY) return env;
    } catch {
      /* unreadable environ: try the next process */
    }
  }
  return null;
}

function pw(state, args, extra = {}) {
  const result = spawnSync("playwright-cli", [`-s=${state.session}`, ...args], {
    cwd: state.dir,
    encoding: "utf8",
    env: { ...process.env, ...(extra.env || {}) },
    maxBuffer: 256 * 1024 * 1024,
    timeout: extra.timeout ?? 180000,
  });
  if (result.error && result.error.code === "ENOENT") {
    fail("playwright-cli not found; install it with: npm install -g @playwright/cli@latest");
  }
  const clean = (text) =>
    (text || "")
      .split("\n")
      .filter((line) => !/^[╔║╚]/.test(line))
      .join("\n");
  return { stdout: clean(result.stdout), stderr: clean(result.stderr), status: result.status };
}

// Run `body(page, P, T)` inside the browser session and return its reply as
// {ok, value} or {ok: false, error}. `body` is serialized, so it must be
// self-contained: it sees only `page`, `P`, the tools `T` from makeTools, and
// what it defines.
function tryRun(state, body, params = {}, extra = {}) {
  const file = path.join(state.dir, ".digitize-run.js");
  fs.writeFileSync(
    file,
    `async page => {
  const P = ${JSON.stringify(params)};
  const body = ${body.toString()};
  const T = (${makeTools.toString()})(page, P);
  try {
    await page.evaluate(${JSON.stringify(INPAGE)});
    await T.start();
    return JSON.stringify({ ok: true, value: await body(page, P, T) });
  } catch (error) {
    return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
  } finally {
    await T.dispose();
  }
}
`,
  );
  const { stdout, stderr } = pw(state, ["--raw", "run-code", `--filename=${file}`], extra);
  for (const line of stdout.split("\n")) {
    if (!line.startsWith('"')) continue;
    try {
      return JSON.parse(JSON.parse(line));
    } catch {
      /* not the result line */
    }
  }
  return {
    ok: false,
    error: `browser session gave no result: ${(stdout + stderr).trim().slice(0, 600) || "(empty)"}`,
  };
}

function run(state, body, params = {}, extra = {}) {
  const reply = tryRun(state, body, params, extra);
  if (!reply.ok) fail(reply.error);
  return reply.value;
}

// -------------------------------------------------------------- geometry

const WORLD = (zoom) => 512 * Math.pow(2, zoom);
const mercX = (lng, zoom) => ((lng + 180) / 360) * WORLD(zoom);
const mercY = (lat, zoom) =>
  ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * WORLD(zoom);
const unmercX = (x, zoom) => (x / WORLD(zoom)) * 360 - 180;
const unmercY = (y, zoom) =>
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / WORLD(zoom)))) * 180) / Math.PI;

/**
 * Snap a hand-placed outline to right angles, the way iD's "square" does.
 * Returns the input unchanged when the shape is not close to rectilinear.
 */
function squareRing(points, toleranceDeg = 22) {
  if (points.length < 4) return points;
  const n = points.length;
  const edges = points.map((p, i) => {
    const q = points[(i + 1) % n];
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    return { p, q, len: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) };
  });
  // Dominant direction modulo 90 degrees, weighted by edge length.
  let sin = 0;
  let cos = 0;
  for (const e of edges) {
    sin += e.len * Math.sin(4 * e.angle);
    cos += e.len * Math.cos(4 * e.angle);
  }
  const theta = Math.atan2(sin, cos) / 4;
  const quarter = Math.PI / 2;
  for (const e of edges) {
    const turns = Math.round((e.angle - theta) / quarter);
    const deviation = Math.abs(e.angle - theta - turns * quarter);
    if ((deviation * 180) / Math.PI > toleranceDeg) return points;
    e.axis = ((turns % 2) + 2) % 2;
  }
  // Merge runs of same-axis edges into one line, then intersect neighbours.
  const lines = [];
  for (const e of edges) {
    const normal =
      e.axis === 0 ? [-Math.sin(theta), Math.cos(theta)] : [Math.cos(theta), Math.sin(theta)];
    const mid = [(e.p[0] + e.q[0]) / 2, (e.p[1] + e.q[1]) / 2];
    const offset = normal[0] * mid[0] + normal[1] * mid[1];
    const last = lines[lines.length - 1];
    if (last && last.axis === e.axis) {
      last.offset = (last.offset * last.len + offset * e.len) / (last.len + e.len);
      last.len += e.len;
    } else lines.push({ axis: e.axis, normal, offset, len: e.len });
  }
  if (lines.length > 1 && lines[0].axis === lines[lines.length - 1].axis) {
    const tail = lines.pop();
    lines[0].offset =
      (lines[0].offset * lines[0].len + tail.offset * tail.len) / (lines[0].len + tail.len);
    lines[0].len += tail.len;
  }
  if (lines.length < 4 || lines.length % 2) return points;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const a = lines[(i + lines.length - 1) % lines.length];
    const b = lines[i];
    const det = a.normal[0] * b.normal[1] - a.normal[1] * b.normal[0];
    if (Math.abs(det) < 1e-9) return points;
    out.push([
      Math.round(((a.offset * b.normal[1] - b.offset * a.normal[1]) / det) * 10) / 10,
      Math.round(((a.normal[0] * b.offset - b.normal[0] * a.offset) / det) * 10) / 10,
    ]);
  }
  return out;
}

function normalizeFeature(raw, index) {
  const where = `feature ${index + 1}`;
  const type = {
    polygon: "polygon",
    area: "polygon",
    line: "line",
    way: "line",
    point: "point",
    marker: "point",
  }[String(raw.type || "").toLowerCase()];
  if (!type) fail(`${where}: "type" must be polygon, line or point`);
  let px = raw.px;
  if (type === "point" && Array.isArray(px) && typeof px[0] === "number") px = [px];
  if (
    !Array.isArray(px) ||
    px.some((p) => !Array.isArray(p) || p.length !== 2 || p.some((v) => !Number.isFinite(v)))
  ) {
    fail(`${where}: "px" must be a list of [x, y] page-pixel pairs`);
  }
  if (type === "polygon") {
    const first = px[0];
    const last = px[px.length - 1];
    if (px.length > 3 && first[0] === last[0] && first[1] === last[1]) px = px.slice(0, -1);
    if (px.length < 3) fail(`${where}: a polygon needs at least 3 vertices`);
  }
  if (type === "line" && px.length < 2) fail(`${where}: a line needs at least 2 vertices`);
  const tags = {};
  for (const [key, value] of Object.entries(raw.tags || {})) tags[key] = String(value);
  const square = raw.square ?? (type === "polygon" && "building" in tags);
  if (type === "polygon" && square) px = squareRing(px);
  return { type, px, tags, replace: raw.replace ? String(raw.replace) : null };
}

const featureId = (text) =>
  /^\d+$/.test(String(text).replace(/^#/, ""))
    ? `feature-${String(text).replace(/^#/, "")}`
    : String(text);

// ------------------------------------------------- in-browser command bodies

// Helpers shared by the bodies below. Like them it is serialized into the
// browser session, so it sees only `page` and `P`.
function makeTools(page, P) {
  const speed = P.speed || 1;
  const flights = new Set();
  let lastTraffic = Date.now();
  const began = (request) => {
    flights.add(request);
    lastTraffic = Date.now();
  };
  const ended = (request) => {
    flights.delete(request);
    lastTraffic = Date.now();
  };
  page.on("request", began);
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);

  const T = {
    pointer: null,
    pace: (ms) => page.waitForTimeout(Math.max(8, Math.round(ms / speed))),

    async start() {
      T.pointer = await page.evaluate(() => window.__digitize.pointer || null);
    },

    async dispose() {
      page.off("request", began);
      page.off("requestfinished", ended);
      page.off("requestfailed", ended);
      await page
        .evaluate((pointer) => {
          if (pointer) window.__digitize.pointer = pointer;
        }, T.pointer)
        .catch(() => {});
    },

    // The camera at rest and no tile in flight for half a second.
    async settle(timeout = 15000) {
      const started = Date.now();
      const atRest = await page.evaluate(() => window.__digitize.atRest());
      while (Date.now() - started < timeout) {
        if (flights.size === 0 && Date.now() - lastTraffic > 500) return atRest;
        await page.waitForTimeout(100);
      }
      return false;
    },

    // Eased pointer travel, so the cursor and the rubber band are watchable.
    // Each synthetic move costs ~15-20 ms (the map redraws the rubber band),
    // so the step count alone sets how long the glide takes.
    async glide(x, y) {
      if (!T.pointer) T.pointer = [x - 120, y - 90];
      const [px, py] = T.pointer;
      const duration = Math.min(360, 80 + Math.hypot(x - px, y - py) * 0.8) / speed;
      const steps = Math.max(2, Math.round(duration / 20));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const k = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        await page.mouse.move(px + (x - px) * k, py + (y - py) * k);
      }
      T.pointer = [x, y];
    },

    async click(x, y) {
      await T.glide(x, y);
      await T.pace(40);
      await page.mouse.click(x, y);
      await T.pace(60);
    },

    async clickOn(locator, what) {
      const box = await locator.first().boundingBox();
      if (!box) throw new Error(`no ${what} to click`);
      await T.click(box.x + box.width / 2, box.y + box.height / 2);
    },

    activeMode: () => page.evaluate(() => window.__digitize.activeMode()),
    ids: () => page.evaluate(() => window.__digitize.drawnIds()),

    // Arm a toolbar tool, leaving it alone when it is already the active one.
    async arm(mode) {
      if ((await T.activeMode()) === mode) return;
      await T.clickOn(
        page.locator(`.geo-editor-tool-button[data-mode="${mode}"]`),
        `"${mode}" tool in the Geo Editor toolbar`,
      );
      await T.pace(150);
    },

    panel: () =>
      page.locator(".geo-editor-attribute-panel:not(.geo-editor-attribute-panel--hidden)"),

    async closePanel() {
      const close = T.panel().locator(".geo-editor-attribute-panel-close");
      if (await close.count()) await close.first().click();
    },

    // Type tags into the open Feature properties form and save it. Returns the
    // keys the form has no field for.
    async fillForm(tags, typed) {
      const panel = T.panel();
      const missing = [];
      for (const [key, value] of Object.entries(tags)) {
        const input = panel.locator(`[name="${key.replace(/"/g, '\\"')}"]`);
        if (!(await input.count())) {
          missing.push(key);
          continue;
        }
        if (typed) {
          const box = await input.boundingBox();
          if (box) await T.click(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
          await input.fill("");
          await input.pressSequentially(value, { delay: Math.max(4, Math.round(22 / speed)) });
        } else {
          await input.fill(value);
        }
      }
      const save = panel.locator("[data-save-btn]");
      if (typed) await T.clickOn(save, "Save button in the Feature properties form");
      else await save.first().click();
      return missing;
    },

    features: () => page.evaluate(() => window.__digitize.features()),

    // Pick a sketch the way a person does: the Select tool, then a click on
    // it, at a pixel no other sketch shares. Returns the sketch as it was, or
    // null when the id is unknown.
    async select(id) {
      const target = await page.evaluate(async (id) => {
        const D = window.__digitize;
        const all = await D.features();
        const feature = all.find((item) => item.id === id);
        if (!feature) return null;
        const point = D.clickPoint(
          feature,
          all.filter((item) => item.id !== id),
        );
        return { feature, point };
      }, id);
      if (!target) return null;
      if (!target.point) {
        throw new Error(
          `no pixel of ${id} is both inside the safe rect and clear of other features; goto it or zoom in, then try again`,
        );
      }
      await T.arm("select");
      await T.click(target.point[0], target.point[1]);
      await T.pace(250);
      return target.feature;
    },

    // What it takes to trace a sketch again, for a reply that reports its loss.
    redrawable: (feature) =>
      JSON.stringify({
        type: feature.kind,
        tags: feature.tags,
        px: (feature.kind === "polygon" ? feature.px.slice(0, -1) : feature.px).map((p) =>
          p.map(Math.round),
        ),
      }),

    // Select a sketch and press the toolbar's Delete. Returns the sketch as it
    // was, or null when the id is already gone. The editor's Undo does not
    // bring a deleted sketch back, so the reply carries what a redraw needs.
    async remove(id) {
      const before = await T.features();
      const removed = await T.select(id);
      if (!removed) return null;
      await T.clickOn(
        page.locator('.geo-editor-tool-button[data-mode="delete"]'),
        "Delete tool in the Geo Editor toolbar",
      );
      let after = before.map((item) => item.id);
      for (let i = 0; i < 25 && after.length === before.length; i++) {
        await page.waitForTimeout(80);
        after = await T.ids();
      }
      await T.closePanel();
      if (after.length === before.length) {
        throw new Error(`clicking ${id} did not select it, so nothing was deleted`);
      }
      if (after.includes(id)) {
        const lost = before.filter((item) => !after.includes(item.id));
        throw new Error(
          `the click meant for ${id} deleted ${lost.map((item) => item.id).join(", ")} instead; redraw from ${lost.map(T.redrawable).join(" ")}`,
        );
      }
      return removed;
    },
  };
  return T;
}

async function bodyOpen(page, P, T) {
  await page.waitForSelector(".maplibregl-map", { timeout: 90000 });
  let view = null;
  for (let i = 0; i < 80 && !view; i++) {
    view = await page.evaluate(() => window.__digitize.cmd("getView").catch(() => null));
    if (!view) await page.waitForTimeout(500);
  }
  if (!view) throw new Error("GeoLibre's command bridge did not answer; the URL needs ?embed=1");
  await page.evaluate(async (P) => {
    const D = window.__digitize;
    const project = await D.project();
    project.name = P.name;
    project.preferences = project.preferences || {};
    project.preferences.map = {
      ...(project.preferences.map || {}),
      projection: "mercator",
      zoomToNewLayers: false,
      geoEditor: { showAfterDraw: true, fields: P.fields, snapTolerancePx: P.snap },
    };
    project.mapView = {
      ...(project.mapView || {}),
      center: P.center,
      zoom: P.zoom,
      bearing: 0,
      pitch: 0,
    };
    D.loadProject(project);
  }, P);
  await page.waitForTimeout(1200);
  const imagery = await page.evaluate(async (P) => {
    const D = window.__digitize;
    const layers = await D.cmd("listLayers");
    const existing = layers.find((layer) => layer.name === P.imagery.name);
    if (existing) return existing.id;
    if (P.imagery.cog) return D.cmd("addCogLayer", { url: P.imagery.url, name: P.imagery.name });
    return D.cmd("addTileLayer", {
      url: P.imagery.url,
      name: P.imagery.name,
      options: { attribution: P.imagery.attribution, maxzoom: P.imagery.maxzoom, tileSize: 256 },
    });
  }, P);
  if (!(await page.locator(".geo-editor-tool-button[data-mode]").count())) {
    await page.locator('button[aria-label="GeoEditor"]').first().click();
    await page.waitForSelector(".geo-editor-tool-button[data-mode]", { timeout: 30000 });
  }
  await page.waitForTimeout(500);
  await page.evaluate(
    (P) =>
      window.__digitize.cmd("flyTo", {
        center: P.center,
        zoom: P.zoom,
        bearing: 0,
        pitch: 0,
        duration: 0,
      }),
    P,
  );
  const settled = await T.settle();
  return page.evaluate(
    async ({ P, settled, imagery }) => {
      const D = window.__digitize;
      D.hud(P.caption);
      return {
        view: await D.view(),
        map: D.mapRect(),
        safe: D.safeRect(),
        settled,
        imageryLayer: imagery,
        geoEditor: D.editorOpen(),
      };
    },
    { P, settled, imagery },
  );
}

async function bodyLook(page, P, T) {
  // Pixels only convert with north up and no tilt, so put the map back first.
  const straightened = await page.evaluate(async () => {
    const D = window.__digitize;
    if (!D.tilted(await D.view())) return false;
    await D.cmd("flyTo", { bearing: 0, pitch: 0, duration: 0 });
    return true;
  });
  const settled = await T.settle();
  await page.evaluate(async (P) => {
    const D = window.__digitize;
    const features = await D.features();
    D.chrome(false);
    D.grid(true, { lines: P.grid, ids: P.ids, step: P.step, nodeLabels: P.nodeLabels, features });
  }, P);
  await page.waitForTimeout(150);
  await page.screenshot({ path: P.image, scale: "css" });
  return page.evaluate(
    async ({ settled, straightened }) => {
      const D = window.__digitize;
      D.grid(false);
      D.chrome(true);
      const safe = D.safeRect();
      const features = await D.features();
      const inView = (f) =>
        f.px.some(([x, y]) => x >= safe.x0 && x <= safe.x1 && y >= safe.y0 && y <= safe.y1);
      return {
        settled,
        ...(straightened ? { straightened } : {}),
        view: D._view,
        map: D.mapRect(),
        safe,
        features: features.filter(inView).map((f) => ({
          id: f.id,
          shape: f.shape,
          tags: f.tags,
          px: f.px.map((p) => p.map(Math.round)),
        })),
        total: features.length,
      };
    },
    { settled, straightened },
  );
}

async function bodyGoto(page, P, T) {
  await page.evaluate(async (P) => {
    const D = window.__digitize;
    const view = await D.view();
    let center = P.center;
    if (P.by) {
      const safe = D.safeRect();
      const m = D.mapRect();
      center = D.toLngLat(
        [
          m.x + m.w / 2 + P.by[0] * (safe.x1 - safe.x0),
          m.y + m.h / 2 + P.by[1] * (safe.y1 - safe.y0),
        ],
        { ...view, bearing: 0, pitch: 0 },
      );
    }
    if (P.caption) D.hud(P.caption);
    await D.cmd("flyTo", {
      center: center || view.center,
      zoom: P.zoom ?? view.zoom,
      bearing: 0,
      pitch: 0,
      duration: P.duration,
    });
  }, P);
  await page.waitForTimeout(P.duration + 100);
  const settled = await T.settle();
  return page.evaluate(async (settled) => {
    const D = window.__digitize;
    return { settled, view: await D.view(), map: D.mapRect(), safe: D.safeRect() };
  }, settled);
}

async function bodyDraw(page, P, T) {
  const drawOne = async (F) => {
    const blocked = await page.evaluate(
      async ({ F, expect }) => {
        const D = window.__digitize;
        if (!D.editorOpen()) return "the Geo Editor toolbar is not open";
        const view = await D.view();
        if (D.tilted(view)) return "the map is rotated or tilted; run look again to straighten it";
        if (expect) {
          const m = D.mapRect();
          const [x, y] = D.toPagePx(expect.center, view);
          const drift = Math.hypot(x - (m.x + m.w / 2), y - (m.y + m.h / 2));
          if (drift > 1.5 || Math.abs(view.zoom - expect.zoom) > 0.002) {
            return "the map moved since the last look, so these pixels no longer match; run look again";
          }
        }
        for (const [x, y] of F.px) {
          const el = document.elementFromPoint(x, y);
          if (!el || !el.classList.contains("maplibregl-canvas")) {
            return `vertex [${x}, ${y}] is not on the open map (under a panel or control); keep inside the safe rect`;
          }
        }
        D.hud(F.caption);
        return null;
      },
      { F, expect: P.expect },
    );
    if (blocked) throw new Error(blocked);

    // Trace one shape and tag it. Returns null when the editor made nothing.
    const trace = async (type, px, tags) => {
      const before = await T.ids();
      await T.arm({ polygon: "polygon", line: "line", point: "marker" }[type]);
      for (const [x, y] of px) await T.click(x, y);
      if (type === "polygon") await T.click(px[0][0], px[0][1]);
      if (type === "line") {
        await T.pace(100);
        await page.mouse.click(T.pointer[0], T.pointer[1]);
      }
      let id = null;
      for (let i = 0; i < 40 && !id; i++) {
        await page.waitForTimeout(60);
        id = (await T.ids()).find((item) => !before.includes(item)) || null;
      }
      if (!id) {
        await page.keyboard.press("Escape");
        return null;
      }
      // Tags go in through the Feature properties form, as a person types them.
      let untagged = Object.keys(tags);
      await page.waitForTimeout(80);
      if (await T.panel().count()) {
        if (untagged.length) untagged = await T.fillForm(tags, P.form);
        else await T.closePanel();
      }
      return { id, untagged };
    };

    const old = F.replace ? await T.remove(F.replace) : null;
    const made = await trace(F.type, F.px, F.tags);
    if (!made) {
      // The outline being replaced is already deleted: trace it again as it was.
      let note = "";
      if (old) {
        const again = JSON.parse(T.redrawable(old));
        const back = await trace(again.type, again.px, again.tags);
        note = back
          ? `; ${old.id}, which it was replacing, was redrawn as ${back.id}`
          : `; ${old.id} was deleted and could not be redrawn from ${T.redrawable(old)}`;
      }
      throw new Error(
        `the shape did not finish (no new feature); it was cancelled with Escape${note}`,
      );
    }
    return page.evaluate(
      async ({ id, untagged, style }) => {
        const D = window.__digitize;
        await D.styleSketches(style);
        const f = (await D.features()).find((item) => item.id === id);
        return {
          id,
          ...(f ? { shape: f.shape, tags: f.tags, px: f.px.map((p) => p.map(Math.round)) } : {}),
          ...(untagged.length ? { untagged } : {}),
        };
      },
      { id: made.id, untagged: made.untagged, style: P.style },
    );
  };

  // A bad shape fails alone, not the batch.
  const results = [];
  for (const F of P.features) {
    try {
      results.push({ index: F.index, ok: true, ...(await drawOne(F)) });
    } catch (error) {
      results.push({
        index: F.index,
        ok: false,
        type: F.type,
        tags: F.tags,
        error: String((error && error.message) || error),
      });
    }
    await T.pace(60);
  }
  return results;
}

// Put the tools down, so the Sketches layer shows as it is saved.
async function bodyIdle(page, P) {
  const reset = page.locator('.geo-editor-tool-button[title^="Clear selection"]').first();
  const active = await page.evaluate(() => window.__digitize.activeMode());
  if (active && (await reset.count())) await reset.click();
  await page.waitForTimeout(250);
  return page.evaluate(async (P) => {
    const D = window.__digitize;
    if (P.caption !== undefined) D.hud(P.caption);
    return { sketchesLayer: await D.styleSketches(P.style), total: (await D.drawnIds()).length };
  }, P);
}

async function bodyEdit(page, P, T) {
  const out = { removed: [], missing: [], tagged: null };
  for (const id of P.remove || []) ((await T.remove(id)) ? out.removed : out.missing).push(id);
  if (P.tag) {
    const { id, tags } = P.tag;
    const before = await T.features();
    if (!(await T.select(id))) throw new Error(`no feature ${id}`);
    if (!(await T.panel().count())) {
      throw new Error(`clicking ${id} did not open its Feature properties form`);
    }
    const noField = await T.fillForm(tags, true);
    await page.waitForTimeout(300);
    const after = await T.features();
    const now = after.find((item) => item.id === id)?.tags || {};
    const applied = Object.entries(tags).every(
      ([key, value]) => noField.includes(key) || String(now[key] ?? "") === value,
    );
    if (!applied) {
      const changed = after
        .filter((item) => {
          const was = before.find((entry) => entry.id === item.id);
          return was && JSON.stringify(was.tags) !== JSON.stringify(item.tags);
        })
        .map((item) => item.id);
      throw new Error(
        `the click meant for ${id} changed ${changed.join(", ") || "no feature"} instead; check its tags`,
      );
    }
    out.tagged = { id, tags: now, ...(noField.length ? { untagged: noField } : {}) };
  }
  out.total = (await T.ids()).length;
  return out;
}

// Reload the project with a longer tag form; the sketches and camera carry over.
async function bodyFields(page, P, T) {
  const before = await T.ids();
  await page.evaluate(async (P) => {
    const D = window.__digitize;
    const project = await D.project();
    project.preferences.map.geoEditor = {
      ...(project.preferences.map.geoEditor || {}),
      fields: P.fields,
    };
    D.loadProject(project);
  }, P);
  await page.waitForTimeout(1500);
  await page.waitForSelector(".geo-editor-tool-button[data-mode]", { timeout: 30000 });
  await T.settle();
  const after = await T.ids();
  if (after.length !== before.length) {
    throw new Error("the sketches did not survive adding a field to the tag form");
  }
  return { fields: P.fields.map((field) => field.name) };
}

async function bodyCollect(page) {
  return page.evaluate(async () => {
    const D = window.__digitize;
    return { features: await D.cmd("getDrawnFeatures"), view: await D.view() };
  });
}

async function bodyProject(page) {
  return page.evaluate(() => window.__digitize.project());
}

async function bodyHud(page, P) {
  return page.evaluate((P) => {
    window.__digitize.hud(P.caption);
    return { caption: P.caption };
  }, P);
}

// ------------------------------------------------------------------ export

function cleanFeature(feature) {
  let geometry = feature.geometry;
  if (geometry.type === "MultiPolygon" && geometry.coordinates.length === 1) {
    geometry = { type: "Polygon", coordinates: geometry.coordinates[0] };
  }
  if (geometry.type === "MultiLineString" && geometry.coordinates.length === 1) {
    geometry = { type: "LineString", coordinates: geometry.coordinates[0] };
  }
  const round = (coords) =>
    typeof coords[0] === "number"
      ? coords.map((v) => Math.round(v * 1e7) / 1e7)
      : coords.map(round);
  const properties = {};
  for (const [key, value] of Object.entries(feature.properties || {})) {
    if (!key.startsWith("__") && value !== null && value !== undefined && value !== "")
      properties[key] = value;
  }
  return {
    type: "Feature",
    properties,
    geometry: { type: geometry.type, coordinates: round(geometry.coordinates) },
  };
}

function toOsmXml(features) {
  const esc = (text) =>
    String(text).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  const nodes = new Map();
  const nodeXml = [];
  const wayXml = [];
  let nextId = -1;
  const tagXml = (tags) =>
    Object.entries(tags)
      .map(([k, v]) => `    <tag k="${esc(k)}" v="${esc(v)}"/>`)
      .join("\n");
  const node = ([lon, lat], tags) => {
    const key = `${lon},${lat}`;
    if (!tags && nodes.has(key)) return nodes.get(key);
    const id = nextId--;
    if (!tags) nodes.set(key, id);
    const body = tags && Object.keys(tags).length ? `>\n${tagXml(tags)}\n  </node>` : "/>";
    nodeXml.push(
      `  <node id="${id}" action="modify" visible="true" lat="${lat}" lon="${lon}"${body}`,
    );
    return id;
  };
  const way = (coords, tags) => {
    const refs = coords.map((c) => node(c));
    const id = nextId--;
    wayXml.push(
      `  <way id="${id}" action="modify" visible="true">\n${refs.map((r) => `    <nd ref="${r}"/>`).join("\n")}\n${tagXml(tags)}\n  </way>`,
    );
  };
  for (const { geometry, properties } of features) {
    if (geometry.type === "Point") node(geometry.coordinates, properties);
    else if (geometry.type === "LineString") way(geometry.coordinates, properties);
    else if (geometry.type === "Polygon") way(geometry.coordinates[0], properties);
    else if (geometry.type === "MultiPolygon")
      for (const poly of geometry.coordinates) way(poly[0], properties);
    else if (geometry.type === "MultiLineString")
      for (const line of geometry.coordinates) way(line, properties);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="geolibre-digitize" upload="false">\n${nodeXml.join("\n")}\n${wayXml.join("\n")}\n</osm>\n`;
}

// Esri serves a "Map data not yet available" placeholder past an area's deepest
// imagery, so ask its tilemap for the last zoom with real tiles at this spot.
async function esriMaxZoom([lng, lat]) {
  for (let z = 22; z >= 16; z--) {
    const x = Math.floor(mercX(lng, z - 1) / 256);
    const y = Math.floor(mercY(lat, z - 1) / 256);
    try {
      const reply = await fetch(
        `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tilemap/${z}/${y}/${x}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const body = await reply.json();
      if (body.valid && body.data && body.data[0] === 1) return z;
    } catch {
      return IMAGERY.esri.maxzoom;
    }
  }
  return IMAGERY.esri.maxzoom;
}

// ---------------------------------------------------------------- commands

const commands = {
  async open(opts) {
    const session = opts.session;
    if (!opts.center) fail("open needs --center <lng,lat>");
    const center = numbers(opts.center, 2, "--center");
    const zoom = Number(opts.zoom ?? 19);
    const [width, height] = String(opts.size ?? "1440x900")
      .split("x")
      .map(Number);
    const dir = path.resolve(
      opts.dir ||
        path.join(
          os.homedir(),
          "Downloads",
          "geolibre-digitize",
          new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"),
        ),
    );
    fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
    const app = String(
      opts.app || process.env.GEOLIBRE_APP_URL || "https://web.geolibre.app",
    ).replace(/\/+$/, "");
    let imagery = IMAGERY.esri;
    if (opts.imagery && opts.imagery !== "esri") {
      const url = String(opts.imagery);
      const cog = !url.includes("{z}");
      imagery = {
        name: String(opts["imagery-name"] || (cog ? "Imagery (COG)" : "Imagery")),
        url,
        cog,
        attribution: String(opts["imagery-attribution"] || ""),
        maxzoom: Number(opts["imagery-maxzoom"] ?? 22),
      };
    } else {
      const maxzoom = opts["imagery-maxzoom"]
        ? Number(opts["imagery-maxzoom"])
        : await esriMaxZoom(center);
      imagery = { ...imagery, maxzoom };
    }
    const fields = String(opts.fields || DEFAULT_FIELDS)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => ({ ...parseField(item), type: "string" }));
    const state = {
      session,
      dir,
      app,
      imagery: imagery.name,
      size: `${width}x${height}`,
      fields: fields.map(({ name, geometry }) => ({ name, geometry })),
      frame: 0,
      look: null,
      frames: null,
    };
    const url = `${app}/?embed=1&welcome=0&lat=${center[1]}&lon=${center[0]}&zoom=${zoom}`;
    const headed = !opts.headless;
    const env = headed ? displayEnv() : {};
    if (headed && env === null)
      fail("no desktop display found for a headed browser; pass --headless or set DISPLAY");
    pw(state, ["close"]);
    const opened = pw(state, ["open", ...(headed ? ["--headed"] : []), url], { env: env || {} });
    if (opened.status !== 0 && !/opened/.test(opened.stdout)) {
      fail(`could not open the browser: ${(opened.stdout + opened.stderr).trim().slice(0, 500)}`);
    }
    pw(state, ["resize", String(width), String(height)]);
    saveState(state);
    const info = run(state, bodyOpen, {
      name: String(opts.name || "Digitizing session"),
      center,
      zoom,
      fields,
      snap: Number(opts.snap ?? 6),
      imagery,
      caption:
        opts.caption === undefined ? "Claude is digitizing from imagery" : String(opts.caption),
      style: STYLE,
    });
    done({
      session,
      dir,
      app,
      headed,
      imagery: imagery.name,
      imageryMaxZoom: imagery.maxzoom,
      fields: fields.map((f) => `${f.name}:${f.geometry}`),
      ...info,
    });
  },

  look(opts) {
    const state = loadState(opts.session);
    state.frame += 1;
    const image = path.join(
      state.dir,
      "frames",
      `${String(opts.name || `frame-${String(state.frame).padStart(3, "0")}`)}.png`,
    );
    const info = run(state, bodyLook, {
      image,
      grid: !opts["no-grid"],
      ids: !opts["no-ids"],
      step: Number(opts.step ?? 100),
      nodeLabels: !!opts["node-labels"],
    });
    state.look = { center: info.view.center, zoom: info.view.zoom };
    saveState(state);
    done({
      image,
      note: "Image pixels are page pixels: read x,y off the grid labels and stay inside `safe`.",
      ...info,
      view: { ...info.view, metersPerPixel: Math.round(info.view.metersPerPixel * 1000) / 1000 },
    });
  },

  goto(opts) {
    const state = loadState(opts.session);
    const params = { duration: Number(opts.duration ?? 900), caption: opts.caption };
    if (opts.frame !== undefined) {
      const frame = (state.frames || [])[Number(opts.frame) - 1];
      if (!frame) fail(`no frame ${opts.frame}; run frames --bbox first`);
      params.center = frame.center;
      params.zoom = frame.zoom;
    } else {
      if (opts.center) params.center = numbers(opts.center, 2, "--center");
      if (opts.by) params.by = numbers(opts.by, 2, "--by");
      if (opts.zoom !== undefined) params.zoom = Number(opts.zoom);
      if (!params.center && !params.by && params.zoom === undefined)
        fail("goto needs --center, --by, --zoom or --frame");
    }
    const info = run(state, bodyGoto, params);
    state.look = null;
    saveState(state);
    done(info);
  },

  // Tile a bounding box into overlapping views so every feature falls whole
  // inside at least one safe rect.
  frames(opts) {
    const state = loadState(opts.session);
    if (!opts.bbox) fail("frames needs --bbox <west,south,east,north>");
    const [west, south, east, north] = numbers(opts.bbox, 4, "--bbox");
    const here = run(state, bodyGoto, { duration: 0 });
    const zoom = Number(opts.zoom ?? here.view.zoom);
    const overlap = Number(opts.overlap ?? 0.2);
    const { map, safe } = here;
    const sw = safe.x1 - safe.x0;
    const sh = safe.y1 - safe.y0;
    const offX = map.x + map.w / 2 - (safe.x0 + safe.x1) / 2;
    const offY = map.y + map.h / 2 - (safe.y0 + safe.y1) / 2;
    const x0 = mercX(west, zoom);
    const x1 = mercX(east, zoom);
    const y0 = mercY(north, zoom);
    const y1 = mercY(south, zoom);
    const count = (span, size) =>
      Math.max(1, Math.ceil((span - size) / (size * (1 - overlap))) + 1);
    const nx = count(x1 - x0, sw);
    const ny = count(y1 - y0, sh);
    if (nx * ny > Number(opts.max ?? 60)) {
      fail(`${nx * ny} frames at zoom ${zoom}; shrink the bbox, lower --zoom, or raise --max`);
    }
    const at = (start, end, size, n, i) =>
      n === 1 ? (start + end) / 2 : start + size / 2 + (i * (end - start - size)) / (n - 1);
    const frames = [];
    for (let row = 0; row < ny; row++) {
      for (let k = 0; k < nx; k++) {
        const col = row % 2 ? nx - 1 - k : k;
        const cx = at(x0, x1, sw, nx, col) + offX;
        const cy = at(y0, y1, sh, ny, row) + offY;
        frames.push({
          frame: frames.length + 1,
          center: [
            Math.round(unmercX(cx, zoom) * 1e7) / 1e7,
            Math.round(unmercY(cy, zoom) * 1e7) / 1e7,
          ],
          zoom,
        });
      }
    }
    state.frames = frames;
    saveState(state);
    done({ columns: nx, rows: ny, zoom, frames });
  },

  draw(opts) {
    const state = loadState(opts.session);
    const source = opts._[0];
    if (!source) fail("draw needs a features JSON file (or - for stdin)");
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(source === "-" ? 0 : source, "utf8"));
    } catch (error) {
      fail(`could not read features from ${source}: ${error.message}`);
    }
    const list = (Array.isArray(raw) ? raw : raw.features || [raw]).map(normalizeFeature);
    if (!state.look && !opts.force)
      fail("run look first: draw works in the pixels of the latest look image");
    // Tags are typed into the Feature properties form, so each key needs a field.
    // A field for another geometry is widened to all; a missing one is added.
    const addedFields = [];
    if (state.fields) {
      for (const feature of list) {
        for (const name of Object.keys(feature.tags)) {
          const field = state.fields.find((item) => item.name === name);
          if (field && (field.geometry === "all" || field.geometry === feature.type)) continue;
          if (field) field.geometry = "all";
          else state.fields.push({ name, geometry: feature.type });
          addedFields.push(name);
        }
      }
    }
    if (addedFields.length) {
      run(state, bodyFields, {
        fields: state.fields.map((field) => ({ ...field, type: "string" })),
      });
      saveState(state);
    }
    const speed = Number(opts.speed ?? 1);
    const drawn = [];
    const failed = [];
    const jobs = list.map((feature, index) => {
      const label = Object.entries(feature.tags)
        .slice(0, 2)
        .map(([k, v]) => `${k}=${v}`)
        .join(" · ");
      return {
        ...feature,
        index: index + 1,
        replace: feature.replace ? featureId(feature.replace) : null,
        caption: `${opts.caption || "Tracing"} ${index + 1}/${list.length}${label ? ` · ${label}` : ""}`,
      };
    });
    // Short batches keep each browser call well inside its time limit.
    const batch = Number(opts.batch ?? 6);
    for (let i = 0; i < jobs.length; i += batch) {
      const reply = tryRun(state, bodyDraw, {
        features: jobs.slice(i, i + batch),
        speed,
        form: !opts.fast,
        expect: opts.force ? null : state.look,
        style: STYLE,
      });
      const results = reply.ok
        ? reply.value
        : jobs.slice(i, i + batch).map((job) => ({
            index: job.index,
            ok: false,
            type: job.type,
            tags: job.tags,
            error: reply.error,
          }));
      for (const { ok, ...rest } of results) (ok ? drawn : failed).push(rest);
    }
    const idle = run(state, bodyIdle, { style: STYLE, caption: opts["end-caption"] });
    done({
      drawn,
      failed,
      total: idle.total,
      sketchesLayer: idle.sketchesLayer,
      ...(addedFields.length ? { addedFields } : {}),
    });
  },

  delete(opts) {
    const state = loadState(opts.session);
    if (!opts._.length) fail("delete needs one or more feature ids");
    done(run(state, bodyEdit, { remove: opts._.map(featureId) }));
  },

  tag(opts) {
    const state = loadState(opts.session);
    const [id, ...pairs] = opts._;
    if (!id || !pairs.length) fail("tag needs <id> key=value [key=value…]");
    const tags = {};
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq < 1) fail(`bad tag "${pair}", expected key=value`);
      tags[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    done(run(state, bodyEdit, { tag: { id: featureId(id), tags } }));
  },

  list(opts) {
    const state = loadState(opts.session);
    const { features } = run(state, bodyCollect);
    done({
      total: features.length,
      features: features.map((f) => {
        const clean = cleanFeature(f);
        return {
          id: String(f.id ?? f.properties?.__gm_id),
          type: clean.geometry.type,
          tags: clean.properties,
        };
      }),
    });
  },

  export(opts) {
    const state = loadState(opts.session);
    const { features } = run(state, bodyCollect);
    const cleaned = features.map(cleanFeature);
    const out = path.resolve(opts.out || path.join(state.dir, "digitized.geojson"));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(
      out,
      JSON.stringify({ type: "FeatureCollection", features: cleaned }, null, 1) + "\n",
    );
    const result = { geojson: out, features: cleaned.length };
    const byType = {};
    for (const f of cleaned) byType[f.geometry.type] = (byType[f.geometry.type] || 0) + 1;
    result.byType = byType;
    if (opts.project) {
      const project =
        opts.project === true
          ? out.replace(/\.[^.]+$/, "") + ".geolibre.json"
          : path.resolve(String(opts.project));
      fs.writeFileSync(project, JSON.stringify(run(state, bodyProject), null, 1) + "\n");
      result.project = project;
    }
    if (opts.osm) {
      const osm =
        opts.osm === true ? out.replace(/\.[^.]+$/, "") + ".osm" : path.resolve(String(opts.osm));
      fs.writeFileSync(osm, toOsmXml(cleaned));
      result.osm = osm;
    }
    done(result);
  },

  caption(opts) {
    const state = loadState(opts.session);
    done(run(state, bodyHud, { caption: opts._.join(" ") }));
  },

  record(opts) {
    const state = loadState(opts.session);
    const action = opts._[0];
    if (action === "start") {
      const file = path.resolve(opts.out || path.join(state.dir, "digitizing.webm"));
      const result = pw(state, [
        "video-start",
        file,
        `--size=${opts.size || state.size || "1440x900"}`,
      ]);
      state.video = file;
      saveState(state);
      done({ recording: file, log: result.stdout.trim().slice(0, 200) });
    } else if (action === "stop") {
      const result = pw(state, ["video-stop"]);
      done({ video: state.video || null, log: result.stdout.trim().slice(0, 300) });
    } else fail("record needs start or stop");
  },

  status(opts) {
    const state = loadState(opts.session);
    const info = run(state, bodyGoto, { duration: 0 });
    done({ ...state, ...info });
  },

  close(opts) {
    const state = loadState(opts.session);
    pw(state, ["close"]);
    fs.rmSync(statePath(state.session), { force: true });
    fs.rmSync(path.join(state.dir, ".digitize-run.js"), { force: true });
    fs.rmSync(path.join(state.dir, ".playwright-cli"), { recursive: true, force: true });
    done({ closed: state.session, dir: state.dir });
  },
};

const [command, ...rest] = process.argv.slice(2);
const opts = parseArgs(rest);
opts.session = String(opts.session || process.env.DIGITIZE_SESSION || "digitize");
if (!commands[command]) {
  fail(`usage: digitize.mjs <${Object.keys(commands).join("|")}> [options] (see SKILL.md)`);
}
await commands[command](opts);
