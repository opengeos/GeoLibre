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

  it("renders story chapters and preserves parameters in split/story-dashboard layouts", () => {
    const spec = buildPublishedAppSpec(
      stubProject({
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
    assert.match(html, /Chapter One/);
    assert.match(html, /Intro narrative/);
    assert.match(html, /Buffer/);
  });
});
