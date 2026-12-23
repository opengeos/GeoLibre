import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildVpc } from "../packages/plugins/src/plugins/vpc-file.ts";

const A = { href: "https://data.test/a.copc.laz", bbox: [4.99, 50.99, 5, 51] as const };
const B = { href: "https://data.test/ept/b/ept.json", bbox: [5, 51, 5.01, 51.01] as const };

describe("buildVpc", () => {
  it("lists every tile as a feature with its footprint and address", () => {
    const vpc = JSON.parse(
      buildVpc([
        { ...A, bbox: [...A.bbox] },
        { ...B, bbox: [...B.bbox] },
      ]),
    );
    assert.equal(vpc.type, "FeatureCollection");
    assert.deepEqual(
      vpc.features.map((f: { id: string }) => f.id),
      ["a.copc.laz", "b"],
    );
    const [first] = vpc.features;
    assert.deepEqual(first.bbox, A.bbox);
    assert.equal(first.assets.data.href, A.href);
    assert.deepEqual(first.geometry.coordinates[0][0], [4.99, 50.99]);
    assert.deepEqual(first.geometry.coordinates[0][2], [5, 51]);
    assert.equal(first.properties.datetime, null);
  });

  it("keeps the point cloud and projection properties of the source item, and nothing else", () => {
    const vpc = JSON.parse(
      buildVpc([
        {
          ...A,
          bbox: [...A.bbox],
          id: "item-1",
          properties: {
            datetime: "2024-05-01T00:00:00Z",
            "pc:count": 1000,
            "proj:epsg": 6473,
            title: "not kept",
            "eo:cloud_cover": 3,
          },
        },
      ]),
    );
    const [feature] = vpc.features;
    assert.equal(feature.id, "item-1");
    assert.deepEqual(feature.properties, {
      datetime: "2024-05-01T00:00:00Z",
      "pc:count": 1000,
      "proj:epsg": 6473,
    });
    assert.equal(feature.stac_extensions.length, 2);
  });

  it("refuses an empty list", () => {
    assert.throws(() => buildVpc([]), /at least one tile/);
  });

  it("writes a file maplibre-gl-lidar reads back to the same tiles", async () => {
    const { parseVpc } = await import("maplibre-gl-lidar");
    const text = buildVpc([
      { ...A, bbox: [...A.bbox], properties: { "pc:count": 1234 } },
      { ...B, bbox: [...B.bbox] },
    ]);
    const set = parseVpc(JSON.parse(text));
    assert.equal(set.skipped.length, 0);
    assert.deepEqual(
      set.tiles.map((tile) => [tile.url, tile.type]),
      [
        [A.href, "copc"],
        [B.href, "ept"],
      ],
    );
    assert.deepEqual(set.tiles[0].bbox, A.bbox);
    assert.equal(set.tiles[0].pointCount, 1234);
  });
});
