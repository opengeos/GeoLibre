import assert from "node:assert/strict";
import test from "node:test";
import type { StacItem } from "../packages/plugins/src/plugins/stac-api";
import { lidarTilesOf } from "../packages/plugins/src/plugins/lidar-tiles";
import {
  MAX_POINT_CLOUD_TILES,
  MAX_POINT_CLOUDS,
  pointCloudOf,
  planPointClouds,
  pointCloudsOf,
} from "../packages/plugins/src/plugins/stac-pointclouds";

const item = (id: string, assets: Record<string, unknown>): StacItem =>
  ({ type: "Feature", id, geometry: null, properties: {}, assets }) as unknown as StacItem;

test("an item's COPC asset is preferred over EPT and plain LAZ", () => {
  const found = pointCloudOf(
    item("a", {
      laz: { href: "https://x.test/a.laz", type: "application/vnd.laszip" },
      ept: { href: "https://x.test/a/ept.json", type: "application/json" },
      copc: { href: "https://x.test/a.copc.laz", type: "application/vnd.laszip+copc" },
    }),
  );
  assert.equal(found?.key, "copc");
  assert.equal(
    pointCloudOf(
      item("b", {
        laz: { href: "https://x.test/b.laz" },
        ept: { href: "https://x.test/b/ept.json" },
      }),
    )?.key,
    "ept",
  );
});

test("an item with no loadable point cloud has none", () => {
  assert.equal(pointCloudOf(item("c", { image: { href: "https://x.test/c.tif" } })), undefined);
  // A cloud at an address the readers cannot open is not offered.
  assert.equal(pointCloudOf(item("d", { laz: { href: "abfs://c/d.laz" } })), undefined);
  assert.equal(pointCloudOf(item("e", {})), undefined);
});

test("a set skips results without a cloud, keeps their order, and stops at the limit", () => {
  const items = [
    item("one", { copc: { href: "https://x.test/1.copc.laz" } }),
    item("none", { image: { href: "https://x.test/n.tif" } }),
    ...Array.from({ length: MAX_POINT_CLOUDS + 2 }, (_, i) =>
      item(`m${i}`, { copc: { href: `https://x.test/m${i}.copc.laz` } }),
    ),
  ];
  const { clouds, skipped } = pointCloudsOf(items);
  assert.equal(clouds.length, MAX_POINT_CLOUDS);
  assert.deepEqual(
    clouds.slice(0, 3).map((cloud) => cloud.item.id),
    ["one", "m0", "m1"],
  );
  assert.equal(skipped, 3);
  assert.equal(pointCloudsOf(items, 2).clouds.length, 2);
});

test("streamable clouds with a footprint load as one tile set, the rest alone", () => {
  const box = (): [number, number, number, number] => [0, 0, 1, 1];
  const of = (id: string, href: string) =>
    ({ id, properties: {}, assets: { data: { href } } }) as unknown as StacItem;
  const items = [
    of("a", "https://x.test/a.copc.laz"),
    of("b", "https://x.test/b/ept.json"),
    of("c", "https://x.test/c.laz"),
  ];
  const plan = planPointClouds(items, box);
  assert.deepEqual(
    plan.tiles.map((tile) => tile.item.id),
    ["a", "b"],
  );
  assert.deepEqual(
    plan.singles.map((cloud) => cloud.item.id),
    ["c"],
  );
  // One streamable cloud, or none with a footprint, is not a set.
  assert.equal(planPointClouds(items.slice(0, 1), box).tiles.length, 0);
  assert.equal(planPointClouds(items, () => null).tiles.length, 0);
  assert.equal(planPointClouds(items, () => null).singles.length, 3);
});

test("a lone streamable cloud keeps its place among the results", () => {
  const box = (): [number, number, number, number] => [0, 0, 1, 1];
  const of = (id: string, href: string) =>
    ({ id, properties: {}, assets: { data: { href } } }) as unknown as StacItem;
  const items = [
    of("x", "https://x.test/x.laz"),
    of("y", "https://x.test/y.copc.laz"),
    of("z", "https://x.test/z.laz"),
  ];
  const plan = planPointClouds(items, box);
  assert.equal(plan.tiles.length, 0);
  assert.deepEqual(
    plan.singles.map((cloud) => cloud.item.id),
    ["x", "y", "z"],
  );
});

test("the tile limit can be lifted for a plan that opens nothing", () => {
  const box = (): [number, number, number, number] => [0, 0, 1, 1];
  const items = Array.from(
    { length: MAX_POINT_CLOUD_TILES + 3 },
    (_, index) =>
      ({
        id: `t${index}`,
        properties: {},
        assets: { data: { href: `https://x.test/${index}.copc.laz` } },
      }) as unknown as StacItem,
  );
  const capped = planPointClouds(items, box);
  assert.equal(capped.tiles.length, MAX_POINT_CLOUD_TILES);
  assert.equal(capped.skipped, 3);
  const all = planPointClouds(items, box, Number.POSITIVE_INFINITY);
  assert.equal(all.tiles.length, MAX_POINT_CLOUD_TILES + 3);
  assert.equal(all.skipped, 0);
});

test("a saved tile list is rebuilt from checked fields only", () => {
  const tile = { href: "https://x.test/a.copc.laz", bbox: [0, 0, 1, 1], extra: "x" };
  assert.deepEqual(lidarTilesOf({ lidarTiles: [tile] }), [{ href: tile.href, bbox: tile.bbox }]);
  assert.equal(lidarTilesOf({ lidarTiles: [{ ...tile, href: "file:///etc/passwd" }] }), null);
  assert.equal(lidarTilesOf({ lidarTiles: [{ ...tile, bbox: [0, 0, 1] }] }), null);
  assert.equal(lidarTilesOf({}), null);
});
