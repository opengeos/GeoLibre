import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildVpc, hasCredential } from "../packages/plugins/src/plugins/vpc-file.ts";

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
  });

  it("dates a tile by its item, by its start and end, or else by when the file was written", () => {
    const now = new Date("2024-06-01T00:00:00Z");
    const [dated, ranged, bare] = JSON.parse(
      buildVpc(
        [
          { ...A, bbox: [...A.bbox], properties: { datetime: "2023-01-02T00:00:00Z" } },
          {
            ...A,
            bbox: [...A.bbox],
            id: "r",
            properties: {
              start_datetime: "2023-01-01T00:00:00Z",
              end_datetime: "2023-01-09T00:00:00Z",
            },
          },
          { ...B, bbox: [...B.bbox] },
        ],
        now,
      ),
    ).features.map((feature: { properties: unknown }) => feature.properties);
    assert.deepEqual(dated, { datetime: "2023-01-02T00:00:00Z" });
    assert.deepEqual(ranged, {
      datetime: null,
      start_datetime: "2023-01-01T00:00:00Z",
      end_datetime: "2023-01-09T00:00:00Z",
    });
    // STAC allows a null datetime only beside a start and an end.
    assert.deepEqual(bare, { datetime: "2024-06-01T00:00:00.000Z" });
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

  it("gives tiles that share a name distinct ids", () => {
    const vpc = JSON.parse(
      buildVpc([
        { href: "https://one.test/a.copc.laz", bbox: [...A.bbox] },
        { href: "https://two.test/a.copc.laz", bbox: [...A.bbox] },
        { href: "https://two.test/x/a.copc.laz", bbox: [...A.bbox], id: "a.copc.laz" },
      ]),
    );
    assert.deepEqual(
      vpc.features.map((f: { id: string }) => f.id),
      ["a.copc.laz", "a.copc.laz-2", "a.copc.laz-3"],
    );
  });

  it("splits a footprint that crosses the antimeridian", () => {
    const [feature] = JSON.parse(
      buildVpc([{ href: "https://data.test/a.copc.laz", bbox: [179, 0, -179, 1] }]),
    ).features;
    assert.equal(feature.geometry.type, "MultiPolygon");
    assert.deepEqual(feature.geometry.coordinates[0][0][1], [180, 0]);
    assert.deepEqual(feature.geometry.coordinates[1][0][0], [-180, 0]);
    assert.deepEqual(feature.bbox, [179, 0, -179, 1]);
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

describe("hasCredential", () => {
  it("flags addresses that carry a key, token, signature or user", () => {
    for (const href of [
      "https://acct.blob.core.windows.net/c/a.copc.laz?sv=2024&sig=abc",
      "https://b.s3.amazonaws.com/a.copc.laz?X-Amz-Signature=abc",
      "https://b.s3.amazonaws.com/a.copc.laz?X-Amz-Security-Token=abc",
      "https://storage.googleapis.com/b/a.copc.laz?X-Goog-Signature=abc",
      "https://api.test/a.copc.laz?api_key=abc",
      "https://api.test/a.copc.laz?Subscription-Key=abc",
      "https://d1.cloudfront.net/a.copc.laz?Policy=p&Key-Pair-Id=k",
      "https://storage.googleapis.com/b/a.copc.laz?GoogleAccessId=x",
      "https://user:pass@data.test/a.copc.laz",
      "not a url",
    ]) {
      assert.equal(hasCredential(href), true, href);
    }
  });

  it("passes plain web addresses, query and all", () => {
    for (const href of [
      "https://data.test/a.copc.laz",
      "https://data.test/ept/b/ept.json",
      "https://data.test/a.copc.laz?version=2",
    ]) {
      assert.equal(hasCredential(href), false, href);
    }
  });
});
