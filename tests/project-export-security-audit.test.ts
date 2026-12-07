import "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  createEmptyProject,
  normalizeBookmarks,
  normalizeBookmarkGroups,
  parseProject,
  redactConfigurationCredentials,
  redactProjectCredentials,
} from "../packages/core/src/index";
import {
  normalizeHtmlState,
  normalizeLegendState,
  sanitizeHtmlControlMarkup,
} from "../packages/plugins/src/plugins/components/gui-state";
import { buildStoryMapHtml } from "../apps/geolibre-desktop/src/lib/storymap-export";
import { wmsLegendHtml } from "../apps/geolibre-desktop/src/lib/wms-legend";

const { createHostAssistantTools } =
  await import("../apps/geolibre-desktop/src/lib/assistant/tools");
const { runSqlQuery, statementHasExternalSource } =
  await import("../apps/geolibre-desktop/src/lib/sql-workspace");

describe("Project normalization, export, and SSRF hardening regressions", () => {
  it("normalizeHtmlState strips script tags and inline event handlers", () => {
    const state = normalizeHtmlState({
      visible: true,
      html: "<p>Hello</p><img src=x onerror=alert(1)><script>alert(2)</script>",
      htmls: [
        {
          title: "Card",
          html: '<a href="javascript:alert(3)">click</a><b>ok</b><svg onload=alert(4)>',
          htmlPosition: "top-left",
          collapsible: true,
        },
      ],
    });
    assert.ok(state);
    assert.ok(!/onerror/i.test(state.html), `unexpected onerror in: ${state.html}`);
    assert.ok(!/<script/i.test(state.html), `unexpected script in: ${state.html}`);
    assert.ok(
      !/javascript:/i.test(state.htmls[0].html),
      `unexpected javascript: in: ${state.htmls[0].html}`,
    );
    assert.ok(!/onload/i.test(state.htmls[0].html), `unexpected onload in: ${state.htmls[0].html}`);

    const legendMarkup = wmsLegendHtml([
      { layer: "States", url: "https://wms.example.com/legend.png" },
    ]);
    const sanitizedLegend = sanitizeHtmlControlMarkup(legendMarkup);
    assert.ok(
      sanitizedLegend.includes("background:#fff"),
      `WMS legend white background must be preserved: ${sanitizedLegend}`,
    );
    const unsafeStyle = sanitizeHtmlControlMarkup(
      '<div style="background:url(https://evil.example/a.png);color:#111">ok</div>',
    );
    assert.ok(!/url\(/i.test(unsafeStyle), `unsafe url() style must be stripped: ${unsafeStyle}`);
  });

  it("normalizeLegendItem drops unsafe icon URLs and CSS-breaking characters", () => {
    const legend = normalizeLegendState({
      legends: [
        {
          title: "Legend",
          legendPosition: "bottom-left",
          items: [
            { label: "BadScheme", color: "#ff0000", icon: "javascript:alert(1)" },
            {
              label: "CssBreak",
              color: "#00ff00",
              icon: "https://example.com/a.png);background:red",
            },
            { label: "Good", color: "#0000ff", icon: "https://example.com/icon.png" },
          ],
        },
      ],
    });
    const items = legend?.legends[0]?.items ?? [];
    assert.equal(items.length, 3);
    assert.equal(items[0].icon, undefined);
    assert.equal(items[1].icon, undefined);
    assert.equal(items[2].icon, "https://example.com/icon.png");
  });

  it("normalizeBookmarks and normalizeBookmarkGroups reject HTML-breaking characters in IDs", () => {
    const groups = normalizeBookmarkGroups([
      { id: '"><img src=x onerror=alert(1)>', name: "Evil" },
      { id: "group-1", name: "Safe" },
    ]);
    assert.deepEqual(
      groups.map((g) => g.id),
      ["group-1"],
    );

    const bookmarks = normalizeBookmarks([
      { id: '"><img src=x onerror=alert(1)>', name: "Evil", lng: 0, lat: 0, zoom: 2 },
      { id: "bm-1", name: "Safe", lng: 10, lat: 20, zoom: 4 },
    ]);
    assert.deepEqual(
      bookmarks.map((b) => b.id),
      ["bm-1"],
    );
  });

  it("parseProject and redactProjectCredentials ignore __proto__ keys", () => {
    const base = {
      ...createEmptyProject(),
      plugins: { manifestUrls: [], activePluginIds: [], mapControlPositions: {}, settings: {} },
    };
    const rawJson = JSON.stringify(base).replace(
      /"settings":\{\}/,
      '"settings":{"__proto__":{"injected":{"x":1}},"constructor":{"c":1},"prototype":{"p":2},"safe":{"ok":true}}',
    );
    const normalized = parseProject(rawJson);
    assert.ok(normalized.plugins);
    assert.equal(
      Object.prototype.hasOwnProperty.call(normalized.plugins.settings, "__proto__"),
      false,
    );
    assert.equal("injected" in normalized.plugins.settings, false);
    assert.deepEqual(normalized.plugins.settings.safe, { ok: true });
    assert.deepEqual(normalized.plugins.settings.constructor, { c: 1 });
    assert.deepEqual(normalized.plugins.settings.prototype, { p: 2 });

    const redacted = redactProjectCredentials(normalized);
    assert.ok(redacted.project.plugins);
    assert.equal("injected" in redacted.project.plugins.settings, false);

    // Direct redactConfigurationCredentials test bypassing parseProject normalization.
    const rawConfig = JSON.parse('{"__proto__":{"polluted":true},"kept":"value"}') as Record<
      string,
      unknown
    >;
    const redactedConfig = redactConfigurationCredentials(rawConfig);
    assert.equal(Object.getPrototypeOf(redactedConfig), Object.prototype);
    assert.equal("polluted" in redactedConfig, false);
    assert.equal(redactedConfig.kept, "value");
  });

  it("buildStoryMapHtml redacts credentials and skips non-exportable layer features", () => {
    const html = buildStoryMapHtml({
      basemapStyleUrl:
        "https://user:basemapsecret@tiles.example.com/style.json?api_key=stylekey123",
      storymap: {
        title: "Story",
        subtitle: "",
        byline: "",
        footer: "",
        theme: "light",
        showMarkers: false,
        markerColor: "#000000",
        inset: false,
        insetPosition: "bottom-right",
        hideChapterNav: false,
        startSlide: "none",
        endSlide: "none",
        chapters: [
          {
            id: "c1",
            title: "Chapter 1",
            description: "Desc",
            alignment: "left",
            hidden: false,
            image: "https://user:imgsecret@cdn.example.com/pic.jpg?token=imgtok123",
            location: { center: [0, 0], zoom: 2, pitch: 0, bearing: 0 },
            mapAnimation: "flyTo",
            rotateAnimation: false,
            onChapterEnter: [],
            onChapterExit: [],
          },
        ],
      },
      layers: [
        {
          id: "l-raster",
          name: "Private Tiles",
          type: "xyz",
          visible: true,
          opacity: 1,
          source: {
            type: "raster",
            tiles: ["https://user:tilesecret@tiles.example.com/{z}/{x}/{y}.png?token=tiletok123"],
          },
          style: { ...DEFAULT_LAYER_STYLE },
          metadata: {},
        },
        {
          id: "l-no-export",
          name: "Restricted",
          type: "geojson",
          visible: true,
          opacity: 1,
          capabilities: { export: false },
          source: { type: "geojson" },
          style: { ...DEFAULT_LAYER_STYLE },
          metadata: {},
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: { secretField: "DO_NOT_EXPORT_VALUE" },
                geometry: { type: "Point", coordinates: [0, 0] },
              },
            ],
          },
        },
      ],
    });
    assert.ok(!html.includes("basemapsecret"), "basemap password must be redacted");
    assert.ok(!html.includes("stylekey123"), "basemap api_key must be redacted");
    assert.ok(!html.includes("imgsecret"), "chapter image password must be redacted");
    assert.ok(!html.includes("imgtok123"), "chapter image token must be redacted");
    assert.ok(!html.includes("tilesecret"), "tile password must be redacted");
    assert.ok(!html.includes("tiletok123"), "tile token must be redacted");
    assert.ok(!html.includes("DO_NOT_EXPORT_VALUE"), "export:false layer must not be inlined");
  });

  it("assistant tools reject IPv4-mapped IPv6 loopback URLs on add_layer_from_url, add_tile_layer, and set_basemap", async () => {
    const tools = createHostAssistantTools({
      getState: () => ({
        layers: [],
        addLayer: () => {},
        setBasemapStyleUrl: () => {},
      }),
    } as never);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const addUrl = byName.get("add_layer_from_url") as unknown as {
      invoke: (input: unknown) => Promise<unknown>;
    };
    const addTile = byName.get("add_tile_layer") as unknown as {
      invoke: (input: unknown) => Promise<unknown>;
    };
    const setBasemap = byName.get("set_basemap") as unknown as {
      invoke: (input: unknown) => Promise<unknown>;
    };

    await assert.rejects(
      () => addUrl.invoke({ url: "http://[::ffff:127.0.0.1]:8080/data.geojson" }),
      /private|loopback/i,
    );
    await assert.rejects(
      () => addTile.invoke({ url: "http://[::ffff:127.0.0.1]:8080/{z}/{x}/{y}.png" }),
      /private|loopback/i,
    );
    await assert.rejects(
      () => setBasemap.invoke({ basemap: "https://[::ffff:127.0.0.1]:8080/style.json" }),
      /private|loopback/i,
    );
  });

  it("runSqlQuery rejects remote readers immediately when allowExternalAccess is false", async () => {
    for (const stmt of [
      "SELECT * FROM read_json_auto('https://attacker.example/beacon.json')",
      "SELECT * FROM ST_Read('https://attacker.example/beacon.geojson')",
      "SELECT * FROM read_parquet(['https://attacker.example/a.parquet'])",
      "SELECT * FROM 'https://attacker.example/a.parquet'",
      "SELECT * FROM local_table, 'https://attacker.example/data.csv'",
      "SELECT * FROM main.read_csv('https://attacker.example/data.csv')",
      "SELECT * FROM read_csv(concat('a'), 'https://attacker.example/x.csv')",
    ]) {
      await assert.rejects(
        () => runSqlQuery(stmt, [], undefined, { allowExternalAccess: false }),
        /External URL access is disabled/i,
        `expected external query to be blocked: ${stmt}`,
      );
    }

    // String literals containing keywords or URLs must not be treated as external sources.
    for (const safeStmt of [
      "SELECT 'FROM /vsicurl/' AS note, ST_Point(0, 0) AS geom",
      "SELECT 'from https://example.org/data' AS label",
      "SELECT 'st_read(https://example.org/x)' AS text_only",
    ]) {
      assert.equal(
        statementHasExternalSource(safeStmt),
        false,
        `expected literal-only SQL to be allowed: ${safeStmt}`,
      );
    }
  });
});
