import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreProject } from "@geolibre/core";
import {
  buildPublishedAppSpec,
  buildStandaloneAppHtml,
} from "../apps/geolibre-desktop/src/lib/app-publisher";

function stubProject(overrides?: Partial<GeoLibreProject>): GeoLibreProject {
  return {
    version: "1.0.0",
    name: "Wildfire Risk Explorer",
    mapView: { center: [-120, 38], zoom: 6, bearing: 0, pitch: 0 },
    basemapStyleUrl: "https://example.com/style.json",
    basemapVisible: true,
    layers: [],
    ...overrides,
  } as GeoLibreProject;
}

describe("app-publisher", () => {
  it("infers responsive layouts from project story chapters, widgets, and parameters", () => {
    const kiosk = buildPublishedAppSpec(stubProject());
    assert.equal(kiosk.layout, "kiosk");

    const sidebar = buildPublishedAppSpec(
      stubProject({
        appParameters: [
          {
            id: "buffer_m",
            label: "Buffer (m)",
            type: "number",
            value: 500,
            defaultValue: 500,
            min: 0,
            max: 2000,
          },
        ],
      }),
    );
    assert.equal(sidebar.layout, "sidebar");

    const split = buildPublishedAppSpec(
      stubProject({
        widgets: [{ id: "w1", type: "indicator", layerId: "l1", title: "Active Fires" }],
      }),
    );
    assert.equal(split.layout, "split");
  });

  it("renders XSS-safe standalone HTML and rejects unsafe javascript: share URLs", () => {
    const spec = buildPublishedAppSpec(
      stubProject({
        appParameters: [
          {
            id: "p1",
            label: "<script>alert(1)</script>",
            type: "boolean",
            value: true,
            defaultValue: true,
          },
        ],
      }),
      {
        title: "Demo </script><img src=x onerror=alert(1)>",
        shareUrl: "javascript:alert(1)",
        theme: "dark",
      },
    );

    const html = buildStandaloneAppHtml(spec);
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /data-theme="dark"/);
    assert.match(html, /prefers-color-scheme: dark/);
    assert.doesNotMatch(html, /javascript:alert/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /\\u003c\/script\\u003e/);
  });

  it("renders story chapters in visible markup, preserves parameters, and redacts custom-endpoint API keys", () => {
    const spec = buildPublishedAppSpec(
      stubProject({
        preferences: {
          geocoding: {
            providerId: "pelias",
            customEndpoints: { pelias: "https://pelias.internal.example/v1" },
            apiKeys: { pelias: "super-secret-custom-pelias-key" },
          },
          environmentVariables: [
            {
              id: "env1",
              key: "API_SECRET",
              value: "top-secret-token",
              secret: true,
              enabled: true,
            },
          ],
        } as unknown as GeoLibreProject["preferences"],
        appParameters: [
          {
            id: "p1",
            label: "Buffer",
            type: "number",
            value: 100,
            defaultValue: 100,
            min: 0,
            max: 500,
          },
        ],
        widgets: [{ id: "w1", type: "indicator", layerId: "l1", title: "KPI" }],
        storymap: {
          title: "Story",
          chapters: [{ id: "c1", title: "Chapter One", description: "Intro narrative" }],
        } as unknown as GeoLibreProject["storymap"],
      }),
    );
    assert.equal(spec.layout, "story-dashboard");
    const html = buildStandaloneAppHtml(spec);
    const visibleBody = html.split('<script id="geolibre-app-spec"')[0];
    assert.match(visibleBody, /Chapter One/);
    assert.match(visibleBody, /Intro narrative/);
    assert.match(visibleBody, /Buffer/);
    assert.doesNotMatch(html, /super-secret-custom-pelias-key/);
    assert.doesNotMatch(html, /top-secret-token/);
  });

  it("emits a real interactive offline HTML map viewer with pan/zoom, layer toggles, quick filter, legend, and XSS escaping when shareUrl is omitted", () => {
    const spec = buildPublishedAppSpec(
      stubProject({
        layers: [
          {
            id: "layer-xss",
            name: "Parks </script><img src=x onerror=alert(1)>",
            type: "geojson",
            visible: true,
            opacity: 0.8,
            order: 0,
            style: { fillColor: "#10b981", strokeColor: "#064e3b" },
            metadata: {},
            source: {},
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  id: "f1",
                  geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                  properties: { name: "<script>evil()</script>", area: 42 },
                },
              ],
            },
          } as unknown as GeoLibreProject["layers"][number],
        ],
      }),
      {
        title: "Offline Parks Explorer",
        subtitle: "Works without CDN or network",
        layout: "sidebar",
        allowLayerToggle: true,
        showLegend: true,
        allowExport: true,
      },
    );

    const html = buildStandaloneAppHtml(spec);
    assert.match(html, /<svg id="geolibre-map-svg"/);
    assert.match(html, /id="gl-zoom-in"/);
    assert.match(html, /id="gl-zoom-out"/);
    assert.match(html, /id="gl-zoom-reset"/);
    assert.match(html, /id="gl-quick-filter"/);
    assert.match(html, /id="gl-export-json"/);
    assert.match(html, /data-gl-layer-toggle="layer-xss"/);
    assert.match(html, /id="geolibre-feature-popup"/);
    assert.match(html, /geolibre-app-spec/);
    assert.match(html, /document\.createElementNS/);
    assert.match(html, /matchesParams/);
    assert.match(html, /scheduleRender/);
    // Static SVG geometry is pre-rendered inside #geolibre-map-svg for CSP-safe iframe preview
    assert.match(html, /data-static-layer="layer-xss"/);

    // Layer toggles remain rendered when allowLayerToggle=true and showLegend=false
    const togglesOnlyHtml = buildStandaloneAppHtml(
      buildPublishedAppSpec(spec.projectSnapshot, {
        allowLayerToggle: true,
        showLegend: false,
      }),
    );
    assert.match(togglesOnlyHtml, /data-gl-layer-toggle="layer-xss"/);
    assert.doesNotMatch(togglesOnlyHtml, /class="gl-legend"/);

    // Credentialed shareUrl must be rejected so userinfo never leaks into published HTML
    const credSpec = buildPublishedAppSpec(stubProject(), {
      shareUrl: "https://alice:s3cret@share.geolibre.app/p/abc",
    });
    const credHtml = buildStandaloneAppHtml(credSpec);
    assert.doesNotMatch(credHtml, /alice:s3cret/);
    assert.doesNotMatch(credHtml, /<iframe/);
    assert.match(html, /Math\.hypot/);
    assert.match(html, /data-param-id/);
    // No unescaped XSS payloads anywhere in markup or JSON script
    assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
    assert.doesNotMatch(html, /<script>evil\(\)<\/script>/);
    assert.doesNotMatch(html, /innerHTML/);
  });

  it("embeds iframe and omits offline viewer script when a valid https shareUrl is provided", () => {
    const spec = buildPublishedAppSpec(stubProject(), {
      title: "Hosted Map",
      shareUrl: "https://share.geolibre.app/alice/wildfire",
    });
    const html = buildStandaloneAppHtml(spec);
    assert.match(
      html,
      /<iframe class="gl-map-frame" src="https:\/\/share\.geolibre\.app\/alice\/wildfire"/,
    );
    assert.doesNotMatch(html, /id="geolibre-map-svg"/);
  });

  it("excludes hidden fields marked as excluded from projectSnapshot and published HTML", () => {
    const fc = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [-122.4, 37.8] },
          properties: { name: "Public Site", internal_ssn: "999-00-1234" },
        },
      ],
    };
    const spec = buildPublishedAppSpec(
      stubProject({
        layers: [
          {
            id: "l-hidden",
            name: "Sites",
            type: "geojson",
            visible: true,
            opacity: 1,
            style: {},
            source: { type: "geojson" },
            fieldVisibility: { internal_ssn: "excluded", name: "visible" },
            metadata: { embeddedGeoJSON: fc },
            geojson: fc,
          } as unknown as GeoLibreProject["layers"][number],
        ],
      }),
    );

    const layer = spec.projectSnapshot.layers[0];
    assert.deepEqual(layer.geojson?.features[0]?.properties, { name: "Public Site" });
    const embedded = layer.metadata?.embeddedGeoJSON as typeof fc | undefined;
    assert.deepEqual(embedded?.features[0]?.properties, { name: "Public Site" });
    const html = buildStandaloneAppHtml(spec);
    assert.doesNotMatch(html, /999-00-1234/);
    assert.match(html, /Public Site/);
  });
});
