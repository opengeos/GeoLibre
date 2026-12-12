import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CollaborationPresence, GeoLibreProject } from "@geolibre/core";
import {
  appendCursorTrailPoint,
  computeProjectPeerDiff,
  renderCursorTrail,
  resolvePresenterCameraSync,
} from "../apps/geolibre-desktop/src/lib/collab-presence";

describe("collab-presence", () => {
  it("tracks bounded peer cursor trails with smooth TTL opacity decay", () => {
    let trails = appendCursorTrailPoint({}, "peer-1", { lng: -122, lat: 37 }, 1000, {
      maxPoints: 3,
      maxAgeMs: 2000,
    });
    trails = appendCursorTrailPoint(trails, "peer-1", { lng: -121, lat: 38 }, 2000, {
      maxPoints: 3,
      maxAgeMs: 2000,
    });
    const rendered = renderCursorTrail(trails, "peer-1", 2500, { maxAgeMs: 2000 });
    assert.equal(rendered.length, 2);
    assert.ok(Math.abs(rendered[0].opacity - 0.25) < 1e-6);
    assert.ok(Math.abs(rendered[1].opacity - 0.75) < 1e-6);

    // Expired samples are pruned
    const afterExpiry = renderCursorTrail(trails, "peer-1", 5000, { maxAgeMs: 2000 });
    assert.equal(afterExpiry.length, 0);
  });

  it("resolves Follow Presenter camera sync without echoing the local user's own camera", () => {
    const presence: Record<string, CollaborationPresence> = {
      "host-1": {
        displayName: "Alice",
        color: "#3b82f6",
        view: { center: [-100, 40], zoom: 5, bearing: 0, pitch: 0 },
      },
      "guest-1": {
        displayName: "Bob",
        color: "#10b981",
      },
    };

    assert.equal(resolvePresenterCameraSync("host-1", presence, "host-1"), null);
    assert.equal(resolvePresenterCameraSync("guest-1", presence, "host-1"), null);
    const sync = resolvePresenterCameraSync("host-1", presence, "guest-1");
    assert.ok(sync);
    assert.equal(sync.presenterName, "Alice");
    assert.deepEqual(sync.view.center, [-100, 40]);
  });

  it("computes layer-level added, removed, modified, basemap, and view peer diffs", () => {
    const base = {
      version: "1.0.0",
      name: "Shared Map",
      mapView: { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 },
      basemapStyleUrl: "https://a.example/style.json",
      basemapVisible: true,
      layers: [
        { id: "l1", name: "Roads", type: "geojson", visible: true, opacity: 1, order: 0 },
        { id: "l2", name: "Old Layer", type: "geojson", visible: true, opacity: 1, order: 1 },
      ],
    } as unknown as GeoLibreProject;

    const incoming = {
      ...base,
      basemapStyleUrl: "https://b.example/style.json",
      layers: [
        { id: "l1", name: "Roads", type: "geojson", visible: true, opacity: 0.5, order: 0 },
        { id: "l3", name: "New Layer", type: "geojson", visible: true, opacity: 1, order: 1 },
      ],
    } as unknown as GeoLibreProject;

    const diff = computeProjectPeerDiff(base, incoming);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.basemapChanged, true);
    assert.equal(diff.viewChanged, false);
    assert.deepEqual(
      diff.layers.map((d) => [d.layerId, d.change, d.changedFields]),
      [
        ["l1", "modified", ["opacity"]],
        ["l3", "added", []],
        ["l2", "removed", []],
      ],
    );

    // Reordering layers and changing bearing/basemapOpacity are detected cleanly
    const reordered = {
      ...base,
      basemapOpacity: 0.4,
      mapView: { ...base.mapView, bearing: 45 },
      layers: [base.layers[1], base.layers[0]],
    } as unknown as GeoLibreProject;
    const reorderDiff = computeProjectPeerDiff(base, reordered);
    assert.equal(reorderDiff.layerOrderChanged, true);
    assert.equal(reorderDiff.basemapChanged, true);
    assert.equal(reorderDiff.viewChanged, true);
  });
});
