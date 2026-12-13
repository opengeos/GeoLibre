import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  onLidarTileFailure,
  reportLidarTileFailure,
  watchLidarTileOpens,
} from "../packages/plugins/src/plugins/lidar-tiles";

type Open = (setId: string, tileId: string, tile: { url: string }) => Promise<string>;

describe("watchLidarTileOpens", () => {
  function watched() {
    const control = {
      prefix: "opened",
      async _openTile(
        this: { prefix: string },
        _setId: string,
        _id: string,
        tile: { url: string },
      ) {
        if (tile.url.includes("bad")) throw new Error("404");
        return `${this.prefix} ${tile.url}`;
      },
    };
    const seen: [string, number][] = [];
    watchLidarTileOpens(control, (setId, failed) => seen.push([setId, failed]));
    return { open: control._openTile as unknown as Open, seen };
  }

  it("passes a tile that opens straight through", async () => {
    const { open, seen } = watched();
    assert.equal(await open("set", "1", { url: "good" }), "opened good");
    assert.deepEqual(seen, []);
  });

  it("counts each failed tile once per set and still rejects", async () => {
    const { open, seen } = watched();
    await assert.rejects(open("a", "1", { url: "bad1" }), /404/);
    await assert.rejects(open("a", "2", { url: "bad1" }), /404/);
    await assert.rejects(open("a", "3", { url: "bad2" }), /404/);
    await assert.rejects(open("b", "4", { url: "bad1" }), /404/);
    assert.deepEqual(seen, [
      ["a", 1],
      ["a", 2],
      ["b", 1],
    ]);
  });

  it("leaves a control without the method alone", () => {
    const control = {};
    watchLidarTileOpens(control, () => assert.fail("nothing to watch"));
    assert.deepEqual(control, {});
  });
});

describe("onLidarTileFailure", () => {
  it("delivers failures until the listener stops", () => {
    const seen: number[] = [];
    const stop = onLidarTileFailure(({ failed }) => seen.push(failed));
    reportLidarTileFailure({ layerId: "a", layerName: "A", failed: 1, total: 3 });
    stop();
    reportLidarTileFailure({ layerId: "a", layerName: "A", failed: 2, total: 3 });
    assert.deepEqual(seen, [1]);
  });
});
